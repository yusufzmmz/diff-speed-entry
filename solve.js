// diff, but faster: a drop-in replacement for makefun-diff 1.0.0 that returns its exact patch for every
// input, computed with the same rule (common prefix, common suffix, then Myers's greedy search with the
// deletion winning ties) but none of its per-step object churn.
//
// How it works:
// - Lines are interned to small integers through one Map shared by both texts, so every comparison in the
//   search is an integer comparison on Int32Arrays instead of a string comparison.
// - The search keeps the furthest reach of every diagonal in two Int32Array rows (previous level, current
//   level), indexed by the state's position within its level, instead of a linked list of path objects.
// - So the winning path can be replayed backwards, each state also records, in one packed Int32Array, the
//   point its snake started from and whether the edit that led into it was an insertion. Backtracking from
//   the first state that reaches both ends rebuilds the run list the reference's path history would give:
//   consecutive edits of one kind merge exactly as the reference's addToPath merges them.
// - The search is banded: a concrete common subsequence (anchors — lines occurring once in each text —
//   in longest increasing order, with a greedy in-order match of the stretches between them) gives a
//   valid edit script, hence an upper bound U on the edit distance D. A state at level d on diagonal k
//   needs at least |k - (n - m)| further edits, so when d + |k - (n - m)| > U it cannot lie on any script
//   of length <= U, in particular not on the winning one; those states are skipped. Every state the
//   winning path touches, and every state its rivals' reaches depend on, lies inside the band, so every
//   reach inside the band is the reference's reach. Should the band ever fail to reach both ends (it
//   cannot while U >= D), the search is rerun with the full width.
//
// The patch assembly (change runs, hunks with 3 lines of context, "%" for a last line with no newline)
// follows the same rule the reference states in its header.

const KEEP = '=';
const DELETE = '-';
const INSERT = '+';
const CONTEXT = 3;
const FORMAT = 'makefun-diff/1';

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(parts[i] + '\n');
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/** The furthest reach sentinel: no path reaches this diagonal. Real reaches are >= -1. */
const NONE = -1073741824;

/**
 * An upper bound on the middle's edit distance, from a concrete common subsequence: lines whose id
 * occurs exactly once in each text are anchors, the longest run of anchors increasing in both texts is
 * kept, and inside each stretch between two kept anchors a greedy in-order scan matches every line it
 * still can (the repeated lines patience alone would throw away). Keeping the matched lines and deleting
 * and inserting the rest is a valid edit script, of n + m - 2 * (matched lines).
 */
function editDistanceBound(idsA, idsB, vocab) {
  const n = idsA.length;
  const m = idsB.length;
  const countA = new Int32Array(vocab);
  const countB = new Int32Array(vocab);
  const posB = new Int32Array(vocab);
  for (let i = 0; i < n; i++) countA[idsA[i]]++;
  for (let i = 0; i < m; i++) {
    countB[idsB[i]]++;
    posB[idsB[i]] = i;
  }
  // The anchors, in old-text order: their old positions and their (single) new positions.
  const anchorA = [];
  const seq = [];
  for (let i = 0; i < n; i++) {
    const id = idsA[i];
    if (countA[id] === 1 && countB[id] === 1) {
      anchorA.push(i);
      seq.push(posB[id]);
    }
  }
  // The longest anchor run increasing in both texts (patience, with parents to rebuild one such run).
  const tails = [];
  const tailIdx = [];
  const parent = new Int32Array(seq.length);
  for (let s = 0; s < seq.length; s++) {
    const v = seq[s];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < v) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = v;
    tailIdx[lo] = s;
    parent[s] = lo > 0 ? tailIdx[lo - 1] : -1;
  }
  const lis = [];
  for (let s = tails.length === 0 ? -1 : tailIdx[tails.length - 1]; s !== -1; s = parent[s]) lis.push(s);
  lis.reverse();

  // Every new-text line's position, grouped by id (offsets + positions), with one cursor per id that
  // only moves forward as the greedy scan's new-text pointer advances.
  const offsets = new Int32Array(vocab + 1);
  for (let id = 0; id < vocab; id++) offsets[id + 1] = offsets[id] + countB[id];
  const positions = new Int32Array(m);
  const fill = new Int32Array(vocab);
  for (let j = 0; j < m; j++) {
    const id = idsB[j];
    positions[offsets[id] + fill[id]++] = j;
  }
  const cursor = offsets.slice(0, vocab);

  let matched = lis.length;
  let p = 0; // the first new-text line not yet passed
  let aFrom = 0; // the first old-text line of the current stretch
  const greedyStretch = (aTo, bTo) => {
    for (let i = aFrom; i < aTo; i++) {
      const id = idsA[i];
      let c = cursor[id];
      const end = offsets[id + 1];
      while (c < end && positions[c] < p) c++;
      if (c < end && positions[c] < bTo) {
        p = positions[c] + 1;
        c++;
        matched++;
      }
      cursor[id] = c;
    }
  };
  for (const s of lis) {
    greedyStretch(anchorA[s], seq[s]);
    p = seq[s] + 1;
    aFrom = anchorA[s] + 1;
  }
  greedyStretch(n, m);
  return n + m - 2 * matched;
}

/**
 * The edit runs of the middle (idsA into idsB) under the reference's greedy search, banded to the states
 * that can still finish within `bound` edits: [{ kind, count }] in order, or null when the band closed
 * before both ends were reached (the caller then reruns with the full width).
 */
function editRunsBanded(idsA, idsB, bound) {
  const n = idsA.length;
  const m = idsB.length;
  const finalK = n - m;
  let vPrev = new Int32Array(n + m + 2).fill(NONE);
  let vCur = new Int32Array(n + m + 2).fill(NONE);

  // The backtrack history, one packed int per state (d, j): ((snakeStart + 1) << 1) | inserted, where
  // j = (k + d) / 2 is the state's place in its level and the state sits at index d*(d+1)/2 + j.
  const totalStates = ((bound + 1) * (bound + 2)) / 2;
  let hist = new Int32Array(totalStates <= 67108864 ? Math.max(totalStates, 16) : 1 << 22);
  const ensureHist = (idx) => {
    if (idx < hist.length) return;
    let cap = hist.length;
    while (idx >= cap) cap *= 2;
    const grown = new Int32Array(cap);
    grown.set(hist);
    hist = grown;
  };

  // Level 0: the snake from the start, no edit yet. Its packed record is 0 (start -1, not an insertion).
  let x = -1;
  let y = -1;
  while (x + 1 < n && y + 1 < m && idsA[x + 1] === idsB[y + 1]) {
    x++;
    y++;
  }
  vCur[0] = x;
  hist[0] = 0;
  let finalD = -1;
  if (x + 1 >= n && y + 1 >= m) finalD = 0;

  // At level d the band |k - finalK| <= bound - d is, in j, jLow(d) <= j <= jHigh with
  // jHigh = floor((bound + finalK) / 2) the same at every level.
  const jHighCap = Math.floor((bound + finalK) / 2);
  for (let d = 1; finalD < 0; d++) {
    if (d > bound) return null;
    const swap = vPrev;
    vPrev = vCur;
    vCur = swap;
    const levelBase = (d * (d + 1)) / 2;
    ensureHist(levelBase + d);
    let jLow = Math.ceil((2 * d + finalK - bound) / 2);
    if (jLow < 0) jLow = 0;
    const jHigh = Math.min(d, jHighCap);
    for (let j = jLow; j <= jHigh; j++) {
      const k = 2 * j - d;
      // The deletion's path is the (d-1)-reach one place back in the level (diagonal k-1), the
      // insertion's the reach at the same place (diagonal k+1); at the level's edges it does not exist.
      const removeReach = j > 0 ? vPrev[j - 1] : NONE;
      const addReach = j < d ? vPrev[j] : NONE;
      const canRemove = removeReach !== NONE && removeReach + 1 < n;
      const canAdd = addReach !== NONE && addReach - k < m;
      if (!canRemove && !canAdd) {
        vCur[j] = NONE;
        hist[levelBase + j] = 0;
        continue;
      }
      // The candidate further into the old text wins, and the deletion wins a tie (byDeletion >= byInsertion).
      const byDeletion = canRemove ? removeReach + 1 : -2;
      const byInsertion = canAdd ? addReach : -2;
      let start;
      let inserted;
      if (byDeletion >= byInsertion) {
        start = removeReach + 1;
        inserted = 0;
      } else {
        start = addReach;
        inserted = 1;
      }
      let cx = start;
      let cy = start - k;
      while (cx + 1 < n && cy + 1 < m && idsA[cx + 1] === idsB[cy + 1]) {
        cx++;
        cy++;
      }
      vCur[j] = cx;
      hist[levelBase + j] = ((start + 1) << 1) | inserted;
      if (cx + 1 >= n && cy + 1 >= m) {
        finalD = d;
        break;
      }
    }
  }

  // Replay the winning path backwards from (finalD, finalK): each state gives one edit and the snake
  // that followed it; level 0 gives only its snake. Runs are collected in reverse, then flipped and
  // merged where two runs of a kind touch (an edit whose snake was empty touches the previous edit).
  const reversed = [];
  let endX = vCur[(finalK + finalD) >> 1];
  let k = finalK;
  for (let d = finalD; d >= 1; d--) {
    const packed = hist[(d * (d + 1)) / 2 + ((k + d) >> 1)];
    const inserted = packed & 1;
    const start = (packed >> 1) - 1;
    const snake = endX - start;
    if (snake > 0) reversed.push(KEEP, snake);
    reversed.push(inserted ? INSERT : DELETE, 1);
    if (inserted) {
      endX = start;
      k += 1;
    } else {
      endX = start - 1;
      k -= 1;
    }
  }
  const firstSnake = endX + 1;
  if (firstSnake > 0) reversed.push(KEEP, firstSnake);

  const runs = [];
  for (let i = reversed.length - 2; i >= 0; i -= 2) {
    const kind = reversed[i];
    const count = reversed[i + 1];
    const lastRun = runs[runs.length - 1];
    if (lastRun !== undefined && lastRun.kind === kind) lastRun.count += count;
    else runs.push({ kind, count });
  }
  return runs;
}

/** The edit runs of the middle, banded by the patience bound, with the unbanded search as its fallback. */
function editRuns(idsA, idsB, vocab) {
  const bound = editDistanceBound(idsA, idsB, vocab);
  const runs = editRunsBanded(idsA, idsB, bound);
  if (runs !== null) return runs;
  return editRunsBanded(idsA, idsB, idsA.length + idsB.length);
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** makefun-diff's patch of input.old into input.new, computed faster. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;

  // Intern both texts' lines to ids through one map, so equal lines share an id.
  const ids = new Map();
  let nextId = 0;
  const idsA = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const line = a[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = nextId++;
      ids.set(line, id);
    }
    idsA[i] = id;
  }
  const idsB = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const line = b[i];
    let id = ids.get(line);
    if (id === undefined) {
      id = nextId++;
      ids.set(line, id);
    }
    idsB[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && idsA[prefix] === idsB[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && idsA[n - 1 - suffix] === idsB[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  if (prefix + suffix < n || prefix + suffix < m) {
    const mid = editRuns(idsA.subarray(prefix, n - suffix), idsB.subarray(prefix, m - suffix), nextId);
    for (const r of mid) runs.push(r);
  }
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(KEEP, a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, a[at]));
  }
  return out.join('');
}
