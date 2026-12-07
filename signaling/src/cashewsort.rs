//! CashewSort sorting game (`/cashewsort`): crowd labelling of cashew kernel images, played as a grading table.
//! Independent namespace, like `upthere.rs`: it touches nothing else in the server.
//!
//! The browser gets lots of 24 kernels (images only, never their labels) and posts back where each one was flicked.
//! Every flick is a vote. Per question (colour, form, defect) the votes are combined with Dawid–Skene EM: each sorter
//! gets a confusion matrix, each kernel a posterior over classes; gold kernels (known answers) are clamped, so the
//! matrices are anchored to truth, and experts start with a strongly diagonal prior. Lots that look like spam (too
//! fast, or nearly everything in one tin) keep their votes on file but weigh nothing. New lots favour the kernels the
//! crowd is least sure about.
//!
//! Files (`CASHEWSORT_DATA_DIR`, else `signaling/cashewsort-runtime`): `items.json` (written by the game's build: id,
//! image, truth per axis, gold), `votes.jsonl` (append-only, one vote a line; a torn last line is skipped on load),
//! `sorters.json` and `invites.json` (rewritten atomically), `admin.key` (made on first start).
//!
//! Routes: POST `/cashewsort/api/hello`, `/lot`, `/sorted`, `/name`; GET `/board`, `/health`;
//! admin (key in `X-Admin-Key` or `?key=`): GET `/admin/summary`, `/admin/items`, `/admin/sorters`;
//! POST `/admin/sorter`, `/admin/invite`.
use axum::{
    extract::{Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{hash_map::RandomState, HashMap, HashSet},
    fs,
    hash::{BuildHasher, Hasher},
    io::Write,
    path::{Path, PathBuf},
    sync::{atomic::{AtomicU64, Ordering}, Arc},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;

pub const AXES: [&str; 3] = ["colour", "form", "defect"];
pub const CLASSES: [&[&str]; 3] = [&["W", "SW", "SSW", "LBW", "DW"], &["whole", "split", "butt", "piece"], &["clean", "spots", "skin", "mould"]];
const LOT_SIZE: usize = 24;
const GOLD_PER_LOT: usize = 3;
const DONE_CONF: f64 = 0.95;
const DONE_MIN_VOTES: u32 = 3;
const MAX_VOTES: u32 = 9;
const FAST_MEDIAN_MS: u32 = 400;
const ONE_TIN_SHARE: f64 = 0.9;
const IST_OFFSET_MS: i64 = 5 * 3_600_000 + 1_800_000;
const DAY_MS: i64 = 86_400_000;

// ------------------------------------------------------------------ data

#[derive(Clone, Deserialize)]
pub struct ItemFile { pub items: Vec<ItemIn> }
#[derive(Clone, Deserialize)]
pub struct ItemIn { pub id: u32, pub img: String, #[serde(default)] pub truth: HashMap<String, String>, #[serde(default)] pub gold: bool }

#[derive(Clone)]
pub struct Item { pub id: u32, pub img: String, pub truth: [Option<u8>; 3], pub gold: bool }

#[derive(Clone, Serialize, Deserialize, Default)]
pub struct Sorter {
    pub id: String,
    pub device: String,
    pub name: String,
    #[serde(default)] pub expert: bool,
    #[serde(default)] pub muted: bool,
    #[serde(default)] pub created: i64,
    #[serde(default)] pub last_day: i64,
    #[serde(default)] pub streak: u32,
    #[serde(default)] pub best_streak: u32,
    #[serde(default)] pub week: i64,
    #[serde(default)] pub points_week: u64,
    #[serde(default)] pub points_total: u64,
    #[serde(default)] pub sorted_total: u64,
    #[serde(default)] pub lots: u64,
    #[serde(default)] pub lang: String,
    /// checks (gold) seen and matched, per axis
    #[serde(default)] pub checks: [u32; 3],
    #[serde(default)] pub matched: [u32; 3],
    /// repeats seen and answered the same, all axes
    #[serde(default)] pub repeats: u32,
    #[serde(default)] pub consistent: u32,
    /// axes this sorter has had a teaching lot for
    #[serde(default)] pub taught: [bool; 3],
    #[serde(default)] pub last_axis: Option<u8>,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Vote {
    pub t: i64,
    pub u: String,
    pub i: u32,
    pub a: u8,
    /// tin index, or -1 for "not sure" (rolled on to the recheck basket)
    pub c: i8,
    pub ms: u32,
    pub l: String,
    /// 0 calm, 1 rush
    #[serde(default)] pub m: u8,
    /// false: the lot looked like spam; kept on file, weighs nothing
    pub ok: bool,
}

/// Result of one aggregation pass for one axis.
#[derive(Clone, Default)]
pub struct AxisAgg {
    /// item id -> posterior over classes
    pub post: HashMap<u32, Vec<f64>>,
    /// item id -> counted votes (ok, not skipped, sorter not muted)
    pub votes: HashMap<u32, u32>,
    /// sorter id -> expected accuracy (sum over classes of prior * diagonal)
    pub reliability: HashMap<String, f64>,
    pub prior: Vec<f64>,
    pub iterations: u32,
}

struct Inner {
    dir: PathBuf,
    items: Vec<Item>,
    index: HashMap<u32, usize>,
    items_mtime: Option<SystemTime>,
    items_checked: i64,
    sorters: HashMap<String, Sorter>,
    by_device: HashMap<String, String>,
    votes: Vec<Vote>,
    invites: HashMap<String, Value>,
    agg: [AxisAgg; 3],
    dirty: bool,
    admin_key: String,
    votes_file: Option<fs::File>,
}

#[derive(Clone)]
pub struct Shared(Arc<Mutex<Inner>>, Arc<AtomicU64>);

// ------------------------------------------------------------------ helpers

fn now_ms() -> i64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0) }
fn ist_day(t: i64) -> i64 { (t + IST_OFFSET_MS).div_euclid(DAY_MS) }
/// Weeks start on Monday (India time). 1970-01-01 was a Thursday, so shift by 3 days.
fn ist_week(t: i64) -> i64 { (ist_day(t) + 3).div_euclid(7) }

fn random_hex(n: usize, salt: u64) -> String {
    let mut out = String::new();
    let mut k = 0u64;
    while out.len() < n {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(salt ^ k.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        h.write_i64(now_ms());
        out.push_str(&format!("{:016x}", h.finish()));
        k += 1;
    }
    out.truncate(n);
    out
}

/// Small deterministic PRNG for picking lots (seeded per request).
struct Rng(u64);
impl Rng {
    fn new(seed: u64) -> Self { Rng(seed | 1) }
    fn next(&mut self) -> u64 { self.0 ^= self.0 << 13; self.0 ^= self.0 >> 7; self.0 ^= self.0 << 17; self.0 }
    fn unit(&mut self) -> f64 { (self.next() >> 11) as f64 / (1u64 << 53) as f64 }
    fn shuffle<T>(&mut self, v: &mut [T]) { for i in (1..v.len()).rev() { let j = (self.next() % (i as u64 + 1)) as usize; v.swap(i, j); } }
}

fn clean_name(s: &str) -> String {
    let t: String = s.chars().filter(|c| !c.is_control()).collect::<String>().split_whitespace().collect::<Vec<_>>().join(" ");
    t.chars().take(24).collect()
}

fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    fs::rename(&tmp, path)
}

fn data_dir() -> PathBuf {
    if let Ok(d) = std::env::var("CASHEWSORT_DATA_DIR") { return PathBuf::from(d); }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("cashewsort-runtime")
}

fn axis_of(s: &str) -> Option<u8> { AXES.iter().position(|a| *a == s).map(|i| i as u8) }

pub fn load_items(path: &Path) -> Option<Vec<Item>> {
    let text = fs::read_to_string(path).ok()?;
    let f: ItemFile = serde_json::from_str(&text).ok()?;
    Some(f.items.into_iter().map(|it| {
        let mut truth = [None; 3];
        for (a, name) in AXES.iter().enumerate() {
            if let Some(v) = it.truth.get(*name) { truth[a] = CLASSES[a].iter().position(|c| c == v).map(|i| i as u8); }
        }
        Item { id: it.id, img: it.img, truth, gold: it.gold }
    }).collect())
}

// ------------------------------------------------------------------ Dawid–Skene

/// One axis. `votes`: (item, sorter, class) for counted votes only. `gold`: item -> true class (clamped).
/// `experts`: sorters with the strong prior. Returns posteriors, per-sorter reliability and class prior.
pub fn dawid_skene(k: usize, votes: &[(u32, String, u8)], gold: &HashMap<u32, u8>, experts: &HashSet<String>, max_iter: u32) -> AxisAgg {
    let mut items: Vec<u32> = votes.iter().map(|v| v.0).collect();
    items.sort_unstable(); items.dedup();
    let mut sorters: Vec<String> = votes.iter().map(|v| v.1.clone()).collect();
    sorters.sort(); sorters.dedup();
    let ii: HashMap<u32, usize> = items.iter().enumerate().map(|(n, &i)| (i, n)).collect();
    let si: HashMap<&str, usize> = sorters.iter().enumerate().map(|(n, s)| (s.as_str(), n)).collect();
    let vv: Vec<(usize, usize, usize)> = votes.iter().map(|(i, s, c)| (ii[i], si[s.as_str()], *c as usize)).collect();
    let (n, u) = (items.len(), sorters.len());
    // start from majority vote (gold clamped)
    let mut t = vec![vec![0.0f64; k]; n];
    for &(i, _, c) in &vv { t[i][c] += 1.0; }
    for (idx, row) in t.iter_mut().enumerate() {
        if let Some(&g) = gold.get(&items[idx]) { row.iter_mut().for_each(|x| *x = 0.0); row[g as usize] = 1.0; continue; }
        let s: f64 = row.iter().sum::<f64>() + 0.01 * k as f64;
        row.iter_mut().for_each(|x| *x = (*x + 0.01) / s);
    }
    let mut conf = vec![vec![vec![0.0f64; k]; k]; u];
    let mut prior = vec![1.0 / k as f64; k];
    let mut iterations = 0;
    for it in 0..max_iter {
        iterations = it + 1;
        // M step: confusion matrices with Dirichlet priors, class prior
        for (s, m) in conf.iter_mut().enumerate() {
            let (diag, off) = if experts.contains(&sorters[s]) { (20.0, 0.5) } else { (2.0, 0.5) };
            for (j, row) in m.iter_mut().enumerate() { for (l, x) in row.iter_mut().enumerate() { *x = if j == l { diag } else { off }; } }
        }
        for &(i, s, c) in &vv { for j in 0..k { conf[s][j][c] += t[i][j]; } }
        for m in conf.iter_mut() { for row in m.iter_mut() { let z: f64 = row.iter().sum(); row.iter_mut().for_each(|x| *x /= z); } }
        for (j, p) in prior.iter_mut().enumerate() { *p = 1.0 + t.iter().map(|r| r[j]).sum::<f64>(); }
        let z: f64 = prior.iter().sum();
        prior.iter_mut().for_each(|p| *p /= z);
        // E step
        let mut lt = vec![prior.iter().map(|p| p.ln()).collect::<Vec<f64>>(); n];
        for &(i, s, c) in &vv { for j in 0..k { lt[i][j] += conf[s][j][c].ln(); } }
        let mut delta = 0.0f64;
        for idx in 0..n {
            let new: Vec<f64> = if let Some(&g) = gold.get(&items[idx]) {
                (0..k).map(|j| if j == g as usize { 1.0 } else { 0.0 }).collect()
            } else {
                let mx = lt[idx].iter().cloned().fold(f64::NEG_INFINITY, f64::max);
                let e: Vec<f64> = lt[idx].iter().map(|x| (x - mx).exp()).collect();
                let z: f64 = e.iter().sum();
                e.into_iter().map(|x| x / z).collect()
            };
            for j in 0..k { delta = delta.max((new[j] - t[idx][j]).abs()); }
            t[idx] = new;
        }
        if delta < 1e-5 { break; }
    }
    let mut agg = AxisAgg { prior: prior.clone(), iterations, ..Default::default() };
    for (idx, &id) in items.iter().enumerate() { agg.post.insert(id, t[idx].clone()); }
    for &(i, _, _) in &vv { *agg.votes.entry(items[i]).or_insert(0) += 1; }
    for (s, name) in sorters.iter().enumerate() {
        let r: f64 = (0..k).map(|j| prior[j] * conf[s][j][j]).sum();
        agg.reliability.insert(name.clone(), r);
    }
    agg
}

/// Plain majority vote per item (ties broken toward the lower class), for comparison.
pub fn majority(k: usize, votes: &[(u32, String, u8)]) -> HashMap<u32, u8> {
    let mut counts: HashMap<u32, Vec<u32>> = HashMap::new();
    for (i, _, c) in votes { counts.entry(*i).or_insert_with(|| vec![0; k])[*c as usize] += 1; }
    counts.into_iter().map(|(i, v)| {
        let mut b = 0; for j in 0..k { if v[j] > v[b] { b = j; } }
        (i, b as u8)
    }).collect()
}

fn argmax(v: &[f64]) -> usize { let mut b = 0; for j in 0..v.len() { if v[j] > v[b] { b = j; } } b }

// ------------------------------------------------------------------ state

impl Inner {
    fn load(dir: PathBuf) -> Inner {
        let _ = fs::create_dir_all(&dir);
        let items_path = dir.join("items.json");
        let items = load_items(&items_path).unwrap_or_default();
        let items_mtime = fs::metadata(&items_path).and_then(|m| m.modified()).ok();
        let sorters: HashMap<String, Sorter> = fs::read_to_string(dir.join("sorters.json")).ok()
            .and_then(|t| serde_json::from_str::<Vec<Sorter>>(&t).ok()).unwrap_or_default()
            .into_iter().map(|s| (s.id.clone(), s)).collect();
        let by_device = sorters.values().map(|s| (s.device.clone(), s.id.clone())).collect();
        let mut votes = Vec::new();
        if let Ok(text) = fs::read(dir.join("votes.jsonl")) {
            for line in text.split(|&b| b == b'\n') {
                if line.is_empty() || line.contains(&0u8) { continue; }
                if let Ok(v) = serde_json::from_slice::<Vote>(line) { votes.push(v); }
            }
        }
        let invites = fs::read_to_string(dir.join("invites.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
        let key_path = dir.join("admin.key");
        let admin_key = match fs::read_to_string(&key_path) {
            Ok(k) if k.trim().len() >= 16 => k.trim().to_string(),
            _ => { let k = random_hex(32, 0xC45E); let _ = write_atomic(&key_path, k.as_bytes()); k }
        };
        let votes_file = fs::OpenOptions::new().create(true).append(true).open(dir.join("votes.jsonl")).ok();
        let index = items.iter().enumerate().map(|(n, it)| (it.id, n)).collect();
        println!("cashewsort: {} kernels, {} sorters, {} votes, data in {} (admin key in admin.key)", items.len(), sorters.len(), votes.len(), dir.display());
        Inner { dir, items, index, items_mtime, items_checked: now_ms(), sorters, by_device, votes, invites, agg: Default::default(), dirty: true, admin_key, votes_file }
    }

    /// Pick up a new items.json written by the game's build, without a restart.
    fn refresh_items(&mut self) {
        let t = now_ms();
        if t - self.items_checked < 10_000 { return; }
        self.items_checked = t;
        let p = self.dir.join("items.json");
        let m = fs::metadata(&p).and_then(|m| m.modified()).ok();
        if m != self.items_mtime {
            if let Some(items) = load_items(&p) {
                self.index = items.iter().enumerate().map(|(n, it)| (it.id, n)).collect();
                self.items = items;
                self.items_mtime = m;
                self.dirty = true;
                println!("cashewsort: reloaded {} kernels", self.items.len());
            }
        }
    }

    fn save_sorters(&self) {
        let list: Vec<&Sorter> = self.sorters.values().collect();
        if let Ok(b) = serde_json::to_vec(&list) { let _ = write_atomic(&self.dir.join("sorters.json"), &b); }
    }

    fn append_votes(&mut self, vs: &[Vote]) {
        let mut buf = Vec::new();
        for v in vs { if let Ok(mut l) = serde_json::to_vec(v) { l.push(b'\n'); buf.extend(l); } }
        if let Some(f) = self.votes_file.as_mut() { let _ = f.write_all(&buf); let _ = f.sync_data(); }
    }

    fn sorter_for(&mut self, device: &str) -> Option<&mut Sorter> {
        let id = self.by_device.get(device)?.clone();
        self.sorters.get_mut(&id)
    }

    /// Gold answers: synthetic truth for gold items, plus kernels on which >= 2 experts agree and none disagrees.
    fn gold(&self, axis: usize) -> HashMap<u32, u8> {
        let mut g: HashMap<u32, u8> = self.items.iter().filter(|it| it.gold).filter_map(|it| it.truth[axis].map(|c| (it.id, c))).collect();
        let mut ex: HashMap<u32, Vec<u8>> = HashMap::new();
        for v in &self.votes {
            if v.a as usize != axis || v.c < 0 || !v.ok { continue; }
            if self.sorters.get(&v.u).map(|s| s.expert && !s.muted).unwrap_or(false) { ex.entry(v.i).or_default().push(v.c as u8); }
        }
        for (i, cs) in ex {
            if g.contains_key(&i) || cs.len() < 2 { continue; }
            if cs.iter().all(|&c| c == cs[0]) { g.insert(i, cs[0]); }
        }
        g
    }

    fn counted_votes(&self, axis: usize) -> Vec<(u32, String, u8)> {
        self.votes.iter().filter(|v| v.a as usize == axis && v.c >= 0 && v.ok && self.index.contains_key(&v.i)
            && !self.sorters.get(&v.u).map(|s| s.muted).unwrap_or(false))
            .map(|v| (v.i, v.u.clone(), v.c as u8)).collect()
    }

    fn aggregate(&mut self) {
        if !self.dirty { return; }
        for a in 0..3 {
            let votes = self.counted_votes(a);
            let gold = self.gold(a);
            let experts: HashSet<String> = self.sorters.values().filter(|s| s.expert).map(|s| s.id.clone()).collect();
            self.agg[a] = dawid_skene(CLASSES[a].len(), &votes, &gold, &experts, 50);
        }
        self.dirty = false;
    }

    fn reliability(&self, axis: usize, sorter: &Sorter) -> f64 {
        let k = CLASSES[axis].len() as f64;
        // before any data: the prior's expected accuracy
        let fallback = if sorter.expert { 20.0 / (20.0 + 0.5 * (k - 1.0)) } else { 2.0 / (2.0 + 0.5 * (k - 1.0)) };
        self.agg[axis].reliability.get(&sorter.id).cloned().unwrap_or(fallback)
    }

    fn done(&self, axis: usize, id: u32) -> bool {
        let v = self.agg[axis].votes.get(&id).cloned().unwrap_or(0);
        if v >= MAX_VOTES { return true; }
        let p = self.agg[axis].post.get(&id).map(|p| p.iter().cloned().fold(0.0, f64::max)).unwrap_or(0.0);
        v >= DONE_MIN_VOTES && p >= DONE_CONF
    }

    /// The axis with the most kernels still to decide; ties go to the one this sorter did least recently.
    /// The question that most needs votes: many undecided kernels, few votes so far, and one this sorter has done
    /// less of (a change of question keeps a session fresh).
    fn pick_axis(&self, s: &Sorter) -> usize {
        let n = self.items.len().max(1) as f64;
        let mut mine = [0f64; 3];
        for v in &self.votes { if v.u == s.id { mine[v.a as usize] += 1.0; } }
        let mut best = (0usize, -1.0f64);
        for a in 0..3 {
            let left = self.items.iter().filter(|it| !self.done(a, it.id)).count() as f64;
            let votes: u32 = self.agg[a].votes.values().sum();
            let variety = if s.last_axis == Some(a as u8) { 0.5 } else { 1.0 };
            let score = (left + 1.0) * variety / (1.0 + votes as f64 / n) / (1.0 + mine[a] / 48.0);
            if score > best.1 { best = (a, score); }
        }
        best.0
    }

    fn crowd(&self) -> Value {
        let today = ist_day(now_ms());
        let today_votes = self.votes.iter().filter(|v| v.c >= 0 && ist_day(v.t) == today).count();
        let mut lots: HashSet<&str> = HashSet::new();
        for v in &self.votes { if ist_day(v.t) == today { lots.insert(&v.l); } }
        let decided: Vec<usize> = (0..3).map(|a| self.items.iter().filter(|it| self.done(a, it.id)).count()).collect();
        json!({"today_kernels": today_votes, "today_lots": lots.len(), "total_votes": self.votes.len(), "kernels": self.items.len(), "decided": decided})
    }

    fn sorter_json(&self, s: &Sorter) -> Value {
        let eye: Vec<Value> = (0..3).map(|a| if s.checks[a] >= 3 {
            json!(((s.matched[a] as f64 + 1.0) / (s.checks[a] as f64 + 2.0) * 100.0).round())
        } else { Value::Null }).collect();
        let week = ist_week(now_ms());
        json!({"id": s.id, "name": s.name, "expert": s.expert, "streak": s.streak, "best_streak": s.best_streak,
               "points_week": if s.week == week { s.points_week } else { 0 }, "points_total": s.points_total,
               "sorted_total": s.sorted_total, "lots": s.lots, "eye": eye, "checks": s.checks, "matched": s.matched,
               "rank": self.rank(&s.id)})
    }

    fn board(&self) -> Vec<(String, String, u64, u64)> {
        let week = ist_week(now_ms());
        let mut b: Vec<(String, String, u64, u64)> = self.sorters.values().filter(|s| s.week == week && s.points_week > 0 && !s.muted)
            .map(|s| (s.id.clone(), s.name.clone(), s.points_week, s.sorted_total)).collect();
        b.sort_by(|x, y| y.2.cmp(&x.2).then(x.1.cmp(&y.1)));
        b
    }

    fn rank(&self, id: &str) -> Option<usize> { self.board().iter().position(|r| r.0 == id).map(|p| p + 1) }
}

// ------------------------------------------------------------------ router

pub fn router() -> Router {
    let dir = data_dir();
    let state = Shared(Arc::new(Mutex::new(Inner::load(dir))), Arc::new(AtomicU64::new(1)));
    let s2 = state.clone();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(15)).await;
            let mut inner = s2.0.lock().await;
            inner.refresh_items();
            inner.aggregate();
        }
    });
    Router::new()
        // the pages are served here (not by the static fallback) so phones never keep an old page pointing at old code
        .route("/cashewsort/", get(|| page("index.html")))
        .route("/cashewsort/admin/", get(|| page("admin/index.html")))
        .route("/cashewsort/api/health", get(health))
        .route("/cashewsort/api/hello", post(hello))
        .route("/cashewsort/api/lot", post(lot))
        .route("/cashewsort/api/sorted", post(sorted))
        .route("/cashewsort/api/name", post(name))
        .route("/cashewsort/api/board", get(board))
        .route("/cashewsort/api/admin/summary", get(admin_summary))
        .route("/cashewsort/api/admin/items", get(admin_items))
        .route("/cashewsort/api/admin/sorters", get(admin_sorters))
        .route("/cashewsort/api/admin/sorter", post(admin_sorter))
        .route("/cashewsort/api/admin/invite", post(admin_invite))
        .with_state(state)
}

/// Same search as the server's static folder: `QUEST_STATIC_DIR`, `<exe dir>/static`, else the source tree.
fn static_dir() -> PathBuf {
    if let Ok(d) = std::env::var("QUEST_STATIC_DIR") { if Path::new(&d).exists() { return PathBuf::from(d); } }
    if let Some(p) = std::env::current_exe().ok().and_then(|e| e.parent().map(|d| d.join("static"))) { if p.exists() { return p; } }
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("static")
}

async fn page(rel: &'static str) -> Response {
    match tokio::fs::read(static_dir().join("cashewsort").join(rel)).await {
        Ok(b) => ([(header::CONTENT_TYPE, "text/html; charset=utf-8"), (header::CACHE_CONTROL, "no-cache")], b).into_response(),
        Err(_) => (StatusCode::NOT_FOUND, "the sorting game is not published yet").into_response(),
    }
}

fn bad(msg: &str) -> Response { (StatusCode::BAD_REQUEST, Json(json!({"error": msg}))).into_response() }
fn no_store(v: Value) -> Response { ([(header::CACHE_CONTROL, "no-store")], Json(v)).into_response() }

async fn health(State(s): State<Shared>) -> Response {
    let inner = s.0.lock().await;
    no_store(json!({"service": "cashewsort", "kernels": inner.items.len(), "sorters": inner.sorters.len(), "votes": inner.votes.len()}))
}

#[derive(Deserialize)]
struct HelloReq { device: String, #[serde(default)] name: Option<String>, #[serde(default)] lang: Option<String>, #[serde(default)] invite: Option<String> }

async fn hello(State(s): State<Shared>, Json(r): Json<HelloReq>) -> Response {
    if r.device.len() < 16 || r.device.len() > 64 { return bad("device"); }
    let mut inner = s.0.lock().await;
    inner.refresh_items();
    let t = now_ms();
    if !inner.by_device.contains_key(&r.device) {
        let id = random_hex(10, s.1.fetch_add(1, Ordering::Relaxed));
        let n = inner.sorters.len() + 1;
        let name = r.name.as_deref().map(clean_name).filter(|x| !x.is_empty()).unwrap_or_else(|| format!("Sorter {}", 100 + n));
        inner.sorters.insert(id.clone(), Sorter { id: id.clone(), device: r.device.clone(), name, created: t, ..Default::default() });
        inner.by_device.insert(r.device.clone(), id);
    }
    let mut became_expert = false;
    if let Some(code) = r.invite.as_deref().map(|c| c.trim().to_uppercase()) {
        if let Some(inv) = inner.invites.get_mut(&code) {
            let left = inv.get("uses_left").and_then(|v| v.as_u64()).unwrap_or(0);
            if left > 0 { inv["uses_left"] = json!(left - 1); became_expert = true; }
        }
    }
    let lang = r.lang.clone().unwrap_or_default();
    let sj = {
        let me = inner.sorter_for(&r.device).unwrap();
        if became_expert { me.expert = true; }
        if !lang.is_empty() { me.lang = lang.chars().take(8).collect(); }
        me.clone()
    };
    if became_expert {
        if let Ok(b) = serde_json::to_vec(&inner.invites) { let _ = write_atomic(&inner.dir.join("invites.json"), &b); }
        inner.dirty = true;
    }
    inner.save_sorters();
    let classes: Vec<Value> = (0..3).map(|a| json!({"axis": AXES[a], "classes": CLASSES[a]})).collect();
    no_store(json!({"sorter": inner.sorter_json(&sj), "axes": classes, "crowd": inner.crowd(), "lot_size": LOT_SIZE}))
}

#[derive(Deserialize)]
struct LotReq { device: String, #[serde(default)] axis: Option<String> }

async fn lot(State(s): State<Shared>, Json(r): Json<LotReq>) -> Response {
    let mut inner = s.0.lock().await;
    inner.refresh_items();
    // the 15 s background pass keeps posteriors fresh; only the very first lot after a start waits for one
    if inner.agg.iter().all(|a| a.iterations == 0) { inner.aggregate(); }
    if inner.items.is_empty() { return bad("no kernels yet"); }
    let me = match inner.sorter_for(&r.device) { Some(m) => m.clone(), None => return bad("say hello first") };
    let axis = r.axis.as_deref().and_then(axis_of).map(|a| a as usize).unwrap_or_else(|| inner.pick_axis(&me));
    let seen: HashMap<u32, i64> = inner.votes.iter().filter(|v| v.u == me.id && v.a as usize == axis).map(|v| (v.i, v.t)).collect();
    let mut rng = Rng::new(now_ms() as u64 ^ s.1.fetch_add(7919, Ordering::Relaxed).wrapping_mul(0x2545F4914F6CDD1D));
    let teach = !me.taught[axis];
    let gold = inner.gold(axis);
    // checks the sorter has not seen on this axis
    let mut golds: Vec<u32> = gold.keys().cloned().filter(|i| !seen.contains_key(i)).collect();
    if golds.len() < GOLD_PER_LOT { golds = gold.keys().cloned().collect(); }
    golds.sort_unstable();
    rng.shuffle(&mut golds);
    let golds: Vec<u32> = golds.into_iter().take(GOLD_PER_LOT).collect();
    // one repeat, at least 10 minutes old, for a self-consistency check
    let t = now_ms();
    let mut old: Vec<u32> = seen.iter().filter(|(i, &ts)| t - ts > 600_000 && !gold.contains_key(*i)).map(|(i, _)| *i).collect();
    old.sort_unstable();
    rng.shuffle(&mut old);
    let repeat: Vec<u32> = if teach { vec![] } else { old.into_iter().take(1).collect() };
    // the rest: least certain first, fewest votes first, experts get contested kernels
    let agg = &inner.agg[axis];
    let mut pool: Vec<(f64, u32)> = inner.items.iter()
        .filter(|it| !gold.contains_key(&it.id) && !seen.contains_key(&it.id) && !inner.done(axis, it.id))
        .map(|it| {
            let v = agg.votes.get(&it.id).cloned().unwrap_or(0) as f64;
            let unsure = 1.0 - agg.post.get(&it.id).map(|p| p.iter().cloned().fold(0.0, f64::max)).unwrap_or(0.0);
            let contested = if v >= MAX_VOTES as f64 - 1.0 && unsure > 0.3 { 1.0 } else { 0.0 };
            let score = unsure + if v < DONE_MIN_VOTES as f64 { 0.6 } else { 0.0 } - 0.04 * v
                + if me.expert { contested } else { 0.0 } + 0.25 * rng.unit();
            (score, it.id)
        }).collect();
    pool.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    let need = LOT_SIZE - golds.len() - repeat.len();
    let mut chosen: Vec<u32> = pool.into_iter().take(need).map(|x| x.1).collect();
    if chosen.len() < need {
        // everything decided or seen: top up with kernels this sorter has not seen, then anything
        let mut extra: Vec<u32> = inner.items.iter().map(|it| it.id).filter(|i| !chosen.contains(i) && !golds.contains(i) && !repeat.contains(i)).collect();
        extra.sort_by_key(|i| seen.contains_key(i));
        chosen.extend(extra.into_iter().take(need - chosen.len()));
    }
    let mut order: Vec<u32> = chosen.into_iter().chain(repeat.iter().cloned()).collect();
    rng.shuffle(&mut order);
    // checks spread through the lot; on a teaching lot they come first, with the right tin lit
    let mut ids: Vec<u32> = Vec::with_capacity(LOT_SIZE);
    if teach { ids.extend(golds.iter().cloned()); ids.extend(order); }
    else {
        ids = order;
        for (n, g) in golds.iter().enumerate() {
            let at = ((n + 1) * ids.len() / (golds.len() + 1) + (rng.next() % 3) as usize).min(ids.len());
            ids.insert(at, *g);
        }
    }
    let lot_id = random_hex(12, s.1.fetch_add(1, Ordering::Relaxed));
    let items: Vec<Value> = ids.iter().map(|i| {
        let it = &inner.items[inner.index[i]];
        let hint = if teach && golds.contains(i) { gold.get(i).map(|c| json!(c)) } else { None };
        json!({"id": it.id, "img": it.img, "hint": hint})
    }).collect();
    no_store(json!({"lot": lot_id, "axis": AXES[axis], "classes": CLASSES[axis], "teach": teach, "items": items}))
}

#[derive(Deserialize)]
struct SortedVote { item: u32, choice: i8, #[serde(default)] ms: u32 }
#[derive(Deserialize)]
struct SortedReq { device: String, lot: String, axis: String, #[serde(default)] mode: u8, votes: Vec<SortedVote> }

async fn sorted(State(s): State<Shared>, Json(r): Json<SortedReq>) -> Response {
    let axis = match axis_of(&r.axis) { Some(a) => a as usize, None => return bad("axis") };
    if r.votes.is_empty() || r.votes.len() > LOT_SIZE * 2 || r.lot.len() > 32 { return bad("votes"); }
    let k = CLASSES[axis].len() as i8;
    let mut inner = s.0.lock().await;
    let me = match inner.sorter_for(&r.device) { Some(m) => m.clone(), None => return bad("say hello first") };
    if inner.votes.iter().rev().take(400).any(|v| v.l == r.lot && v.u == me.id) { return bad("lot already sorted"); }
    let t = now_ms();
    let gold = inner.gold(axis);
    let prior_votes: HashMap<u32, i8> = inner.votes.iter().filter(|v| v.u == me.id && v.a as usize == axis && v.c >= 0).map(|v| (v.i, v.c)).collect();
    let good: Vec<&SortedVote> = r.votes.iter().filter(|v| inner.index.contains_key(&v.item) && v.choice >= -1 && v.choice < k).collect();
    // spam filters for the whole lot
    let mut times: Vec<u32> = good.iter().filter(|v| v.choice >= 0).map(|v| v.ms).collect();
    times.sort_unstable();
    let median = if times.is_empty() { 0 } else { times[times.len() / 2] };
    let mut per_tin = vec![0usize; k as usize];
    for v in good.iter().filter(|v| v.choice >= 0) { per_tin[v.choice as usize] += 1; }
    let placed: usize = per_tin.iter().sum();
    let one_tin = placed >= 20 && *per_tin.iter().max().unwrap_or(&0) as f64 > ONE_TIN_SHARE * placed as f64;
    let ok = !(placed > 0 && median < FAST_MEDIAN_MS) && !one_tin;
    // checks, repeats and points
    let mut checks = 0u32; let mut matched = 0u32; let mut misses = Vec::new();
    let mut repeats = 0u32; let mut consistent = 0u32;
    let taught_now = !me.taught[axis];
    let mut placed_n = 0u64;
    let mut new_votes = Vec::new();
    for v in &good {
        let is_teach_hint = taught_now && gold.contains_key(&v.item);
        if v.choice >= 0 {
            if let Some(&g) = gold.get(&v.item) {
                if !is_teach_hint {
                    checks += 1;
                    if g as i8 == v.choice { matched += 1; } else {
                        misses.push(json!({"item": v.item, "img": inner.items[inner.index[&v.item]].img, "chose": v.choice, "truth": g}));
                    }
                }
            }
            if let Some(&before) = prior_votes.get(&v.item) { repeats += 1; if before == v.choice { consistent += 1; } }
            placed_n += 1;
        }
        new_votes.push(Vote { t, u: me.id.clone(), i: v.item, a: axis as u8, c: v.choice, ms: v.ms.min(600_000), l: r.lot.clone(), m: r.mode.min(1), ok });
    }
    // points reward trust: each sort earns the sorter's estimated accuracy on this question, from the crowd model
    // (Dawid-Skene) blended with their smoothed check record including this lot, so a new random sorter earns little
    let check_acc = (me.matched[axis] + matched) as f64 + 1.0;
    let check_acc = check_acc / ((me.checks[axis] + checks) as f64 + 2.0);
    let rate = match inner.agg[axis].reliability.get(&me.id) {
        Some(ds) => 0.5 * ds + 0.5 * check_acc,
        None if me.expert => inner.reliability(axis, &me),
        None => check_acc,
    };
    let points = if ok && !me.muted { placed_n * (10.0 * rate).round() as u64 } else { 0 };
    // a sorter clearly below chance on checks is muted (votes kept, weigh nothing)
    let day = ist_day(t);
    let week = ist_week(t);
    let sorted_n = good.iter().filter(|v| v.choice >= 0).count() as u64;
    {
        let m = inner.sorter_for(&r.device).unwrap();
        m.checks[axis] += checks; m.matched[axis] += matched;
        m.repeats += repeats; m.consistent += consistent;
        m.taught[axis] = true; m.last_axis = Some(axis as u8);
        m.lots += 1; m.sorted_total += sorted_n;
        if m.week != week { m.week = week; m.points_week = 0; }
        m.points_week += points; m.points_total += points;
        // streak that pauses: up to two missed days in a row are frozen, never a loss for one day away
        if m.last_day == 0 { m.streak = 1; }
        else if day == m.last_day + 1 || (day > m.last_day + 1 && day <= m.last_day + 3) { m.streak += 1; }
        else if day > m.last_day + 3 { m.streak = 1; }
        m.last_day = m.last_day.max(day);
        m.best_streak = m.best_streak.max(m.streak);
        let chance = 1.0 / k as f64;
        let total_checks: u32 = m.checks.iter().sum();
        let total_matched: u32 = m.matched.iter().sum();
        if !m.expert && total_checks >= 12 && (total_matched as f64) < chance * total_checks as f64 { m.muted = true; }
    }
    inner.append_votes(&new_votes);
    inner.votes.extend(new_votes);
    inner.dirty = true;
    inner.save_sorters();
    let sj = inner.sorter_for(&r.device).unwrap().clone();
    no_store(json!({"ok": ok, "points": points, "checks": {"n": checks, "matched": matched, "misses": misses},
        "repeats": {"n": repeats, "same": consistent}, "sorter": inner.sorter_json(&sj), "crowd": inner.crowd()}))
}

#[derive(Deserialize)]
struct NameReq { device: String, name: String }

async fn name(State(s): State<Shared>, Json(r): Json<NameReq>) -> Response {
    let n = clean_name(&r.name);
    if n.is_empty() { return bad("name"); }
    let mut inner = s.0.lock().await;
    let sj = match inner.sorter_for(&r.device) { Some(m) => { m.name = n; m.clone() } None => return bad("say hello first") };
    inner.save_sorters();
    no_store(json!({"sorter": inner.sorter_json(&sj)}))
}

async fn board(State(s): State<Shared>) -> Response {
    let inner = s.0.lock().await;
    let rows: Vec<Value> = inner.board().into_iter().take(20).enumerate()
        .map(|(n, (id, name, p, sorted))| json!({"rank": n + 1, "id": id, "name": name, "points": p, "sorted": sorted})).collect();
    no_store(json!({"week": rows, "crowd": inner.crowd()}))
}

// ------------------------------------------------------------------ admin

fn authed(inner: &Inner, headers: &HeaderMap, q: &HashMap<String, String>) -> bool {
    let given = headers.get("x-admin-key").and_then(|v| v.to_str().ok()).map(|s| s.to_string()).or_else(|| q.get("key").cloned()).unwrap_or_default();
    let a = given.as_bytes(); let b = inner.admin_key.as_bytes();
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

async fn admin_summary(State(s): State<Shared>, headers: HeaderMap, Query(q): Query<HashMap<String, String>>) -> Response {
    let mut inner = s.0.lock().await;
    if !authed(&inner, &headers, &q) { return (StatusCode::UNAUTHORIZED, "key").into_response(); }
    inner.aggregate();
    let mut axes = Vec::new();
    for a in 0..3 {
        let votes = inner.counted_votes(a);
        let maj = majority(CLASSES[a].len(), &votes);
        let gold = inner.gold(a);
        // accuracy against the hidden truth, on kernels that are NOT checks (the honest test)
        let (mut n, mut maj_ok, mut ds_ok, mut done_n, mut done_ok) = (0, 0, 0, 0, 0);
        for it in &inner.items {
            let Some(truth) = it.truth[a] else { continue };
            if gold.contains_key(&it.id) { continue; }
            let Some(p) = inner.agg[a].post.get(&it.id) else { continue };
            n += 1;
            if maj.get(&it.id) == Some(&truth) { maj_ok += 1; }
            if argmax(p) == truth as usize { ds_ok += 1; }
            if inner.done(a, it.id) { done_n += 1; if argmax(p) == truth as usize { done_ok += 1; } }
        }
        let all_votes = inner.votes.iter().filter(|v| v.a as usize == a).count();
        let spam = inner.votes.iter().filter(|v| v.a as usize == a && !v.ok).count();
        let skips = inner.votes.iter().filter(|v| v.a as usize == a && v.c < 0).count();
        let pct = |x: usize, d: usize| if d == 0 { Value::Null } else { json!((x as f64 / d as f64 * 1000.0).round() / 10.0) };
        axes.push(json!({"axis": AXES[a], "classes": CLASSES[a], "kernels": inner.items.len(), "voted": n, "decided": done_n,
            "votes": all_votes, "counted": votes.len(), "spam_votes": spam, "skips": skips, "gold": gold.len(),
            "accuracy_majority": pct(maj_ok, n), "accuracy_dawid_skene": pct(ds_ok, n), "accuracy_decided": pct(done_ok, done_n),
            "prior": inner.agg[a].prior, "iterations": inner.agg[a].iterations}));
    }
    no_store(json!({"axes": axes, "sorters": inner.sorters.len(), "muted": inner.sorters.values().filter(|s| s.muted).count(),
        "experts": inner.sorters.values().filter(|s| s.expert).count(), "crowd": inner.crowd(), "data_dir": inner.dir.display().to_string()}))
}

async fn admin_items(State(s): State<Shared>, headers: HeaderMap, Query(q): Query<HashMap<String, String>>) -> Response {
    let mut inner = s.0.lock().await;
    if !authed(&inner, &headers, &q) { return (StatusCode::UNAUTHORIZED, "key").into_response(); }
    inner.aggregate();
    let csv = q.get("format").map(|f| f == "csv").unwrap_or(false);
    let mut rows = Vec::new();
    let mut lines = vec!["id,img,axis,label,confidence,votes,decided,contested,gold,truth".to_string()];
    for it in &inner.items {
        for a in 0..3 {
            let post = inner.agg[a].post.get(&it.id);
            let votes = inner.agg[a].votes.get(&it.id).cloned().unwrap_or(0);
            let (label, conf) = post.map(|p| { let b = argmax(p); (Some(CLASSES[a][b]), p[b]) }).unwrap_or((None, 0.0));
            let decided = inner.done(a, it.id);
            let contested = votes >= MAX_VOTES && conf < DONE_CONF;
            let truth = it.truth[a].map(|c| CLASSES[a][c as usize]);
            if csv {
                lines.push(format!("{},{},{},{},{:.4},{},{},{},{},{}", it.id, it.img, AXES[a], label.unwrap_or(""), conf, votes, decided, contested, it.gold, truth.unwrap_or("")));
            } else {
                rows.push(json!({"id": it.id, "img": it.img, "axis": AXES[a], "label": label, "confidence": conf, "posterior": post,
                    "votes": votes, "decided": decided, "contested": contested, "gold": it.gold, "truth": truth}));
            }
        }
    }
    if csv {
        return ([(header::CONTENT_TYPE, "text/csv; charset=utf-8"), (header::CONTENT_DISPOSITION, "attachment; filename=\"cashewsort-labels.csv\""),
                 (header::CACHE_CONTROL, "no-store")], lines.join("\n")).into_response();
    }
    no_store(json!({"items": rows}))
}

async fn admin_sorters(State(s): State<Shared>, headers: HeaderMap, Query(q): Query<HashMap<String, String>>) -> Response {
    let mut inner = s.0.lock().await;
    if !authed(&inner, &headers, &q) { return (StatusCode::UNAUTHORIZED, "key").into_response(); }
    inner.aggregate();
    let mut rows: Vec<Value> = inner.sorters.values().map(|so| {
        let mine: Vec<&Vote> = inner.votes.iter().filter(|v| v.u == so.id).collect();
        let mut ms: Vec<u32> = mine.iter().filter(|v| v.c >= 0).map(|v| v.ms).collect();
        ms.sort_unstable();
        let median_ms = ms.get(ms.len() / 2).cloned();
        let rel: Vec<Value> = (0..3).map(|a| inner.agg[a].reliability.get(&so.id).map(|r| json!((r * 1000.0).round() / 1000.0)).unwrap_or(Value::Null)).collect();
        json!({"id": so.id, "name": so.name, "expert": so.expert, "muted": so.muted, "votes": mine.len(),
            "spam_votes": mine.iter().filter(|v| !v.ok).count(), "skips": mine.iter().filter(|v| v.c < 0).count(),
            "median_ms": median_ms, "reliability": rel, "checks": so.checks, "matched": so.matched,
            "repeats": so.repeats, "consistent": so.consistent, "points_total": so.points_total, "lots": so.lots,
            "streak": so.streak, "lang": so.lang, "created": so.created})
    }).collect();
    rows.sort_by(|a, b| b["votes"].as_u64().cmp(&a["votes"].as_u64()));
    no_store(json!({"sorters": rows}))
}

#[derive(Deserialize)]
struct SorterEdit { id: String, #[serde(default)] expert: Option<bool>, #[serde(default)] muted: Option<bool> }

async fn admin_sorter(State(s): State<Shared>, headers: HeaderMap, Query(q): Query<HashMap<String, String>>, Json(r): Json<SorterEdit>) -> Response {
    let mut inner = s.0.lock().await;
    if !authed(&inner, &headers, &q) { return (StatusCode::UNAUTHORIZED, "key").into_response(); }
    let Some(so) = inner.sorters.get_mut(&r.id) else { return bad("no such sorter") };
    if let Some(e) = r.expert { so.expert = e; }
    if let Some(m) = r.muted { so.muted = m; }
    inner.dirty = true;
    inner.save_sorters();
    no_store(json!({"ok": true}))
}

#[derive(Deserialize)]
struct InviteReq { #[serde(default)] uses: Option<u64>, #[serde(default)] note: Option<String> }

async fn admin_invite(State(s): State<Shared>, headers: HeaderMap, Query(q): Query<HashMap<String, String>>, Json(r): Json<InviteReq>) -> Response {
    let mut inner = s.0.lock().await;
    if !authed(&inner, &headers, &q) { return (StatusCode::UNAUTHORIZED, "key").into_response(); }
    let code = random_hex(8, s.1.fetch_add(13, Ordering::Relaxed)).to_uppercase();
    let uses = r.uses.unwrap_or(1).clamp(1, 500);
    inner.invites.insert(code.clone(), json!({"uses_left": uses, "note": r.note.unwrap_or_default(), "created": now_ms()}));
    if let Ok(b) = serde_json::to_vec(&inner.invites) { let _ = write_atomic(&inner.dir.join("invites.json"), &b); }
    no_store(json!({"code": code, "uses": uses, "link": format!("https://discovery.chilloutgamestudio.com/cashewsort/?invite={code}")}))
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;

    /// 900 kernels, 5 classes, 30 sorters of mixed skill + 6 spammers: Dawid–Skene must beat majority vote.
    #[test]
    fn cashewsort_dawid_skene_beats_majority() {
        let k = 5usize;
        let mut rng = Rng::new(12345);
        let truth: Vec<u8> = (0..900).map(|_| (rng.next() % k as u64) as u8).collect();
        // sorters: 10 good (88 %), 14 fair (62 %), 6 that always pick tin 0 or random
        let mut skill: Vec<(String, f64, u8)> = Vec::new();
        for n in 0..10 { skill.push((format!("good{n}"), 0.88, 0)); }
        for n in 0..14 { skill.push((format!("fair{n}"), 0.62, 0)); }
        for n in 0..3 { skill.push((format!("lazy{n}"), 0.0, 1)); }
        for n in 0..3 { skill.push((format!("rand{n}"), 0.0, 2)); }
        let mut votes = Vec::new();
        for (i, &t) in truth.iter().enumerate() {
            for _ in 0..4 {
                let (name, acc, kind) = &skill[(rng.next() % skill.len() as u64) as usize];
                let c = match kind {
                    1 => 0u8,
                    2 => (rng.next() % k as u64) as u8,
                    // mistakes go mostly to a neighbouring (ordinal) class, as colour mistakes do
                    _ => if rng.unit() < *acc { t } else { let d = if rng.unit() < 0.5 { 1 } else { k as u8 - 1 }; (t + d) % k as u8 },
                };
                votes.push((i as u32, name.clone(), c));
            }
        }
        let gold: HashMap<u32, u8> = (0..900u32).filter(|i| i % 7 == 0).map(|i| (i, truth[i as usize])).collect();
        let agg = dawid_skene(k, &votes, &gold, &HashSet::new(), 50);
        let maj = majority(k, &votes);
        let (mut n, mut m_ok, mut d_ok) = (0, 0, 0);
        for i in 0..900u32 {
            if gold.contains_key(&i) { continue; }
            n += 1;
            if maj.get(&i) == Some(&truth[i as usize]) { m_ok += 1; }
            if argmax(&agg.post[&i]) == truth[i as usize] as usize { d_ok += 1; }
        }
        let (ma, da) = (m_ok as f64 / n as f64, d_ok as f64 / n as f64);
        println!("majority {ma:.3}  dawid-skene {da:.3}  iterations {}", agg.iterations);
        assert!(da > ma + 0.03, "DS {da} should beat majority {ma}");
        assert!(da > 0.85, "DS accuracy {da}");
        // the lazy sorters are found out
        assert!(agg.reliability["lazy0"] < 0.35 && agg.reliability["good0"] > 0.7);
    }

    #[test]
    fn cashewsort_weeks_and_days() {
        // 2026-12-07 is a Monday; 23:30 IST Sunday and 00:30 IST Monday fall in different weeks
        let monday_0030_ist = 1_796_581_800_000i64; // 2026-12-06T19:00:00Z
        let sunday_2330_ist = monday_0030_ist - 3_600_000;
        assert_eq!(ist_day(monday_0030_ist), ist_day(sunday_2330_ist) + 1);
        assert_eq!(ist_week(monday_0030_ist), ist_week(sunday_2330_ist) + 1);
    }
}
