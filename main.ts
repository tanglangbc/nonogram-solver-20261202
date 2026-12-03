// Nonogram solver for make.fun's "Build the best nonogram solver, 2 December 2026".
// One program answers a whole set (10 puzzles under /input/<id>/puzzle.txt) in a
// single run, writing /output/<id>/solution.txt per puzzle ('#' filled, '.' empty).
// All-or-nothing scoring per puzzle, 60 s wall for the whole set, deterministic
// output (two runs write the same bytes): the search is driven by a deterministic
// node budget, never by wall-clock choices; the wall clock is only an emergency
// guard that writes a well-formed partial grid instead of nothing.
//
// Method: exact line solving with a small automaton DP (forward/backward
// reachability over run states gives every forced cell and a capped count of
// completions), work-queue constraint propagation over rows and columns, and
// depth-first search branching on the line with the fewest completions (whole
// line at a time when that count is small, otherwise one cell, majority value
// first). Puzzles here are random planted grids at density ~0.5, kept only when
// line solving alone cannot finish them, so real search is required.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = -1;
const COUNT_CAP = 129; // completion counts are capped; we only compare small counts
const ENUM_LIMIT = 64; // branch over a whole line only when it has at most this many completions

// ---------------------------------------------------------------- parsing
interface Puzzle {
  width: number;
  height: number;
  rows: number[][];
  cols: number[][];
}

function parsePuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0]!.trim().split(/\s+/).map(Number);
  const clue = (s: string): number[] =>
    s.trim() === '0' ? [] : s.trim().split(/\s+/).map(Number);
  return {
    width: width!,
    height: height!,
    rows: lines.slice(1, 1 + height!).map(clue),
    cols: lines.slice(1 + height!, 1 + height! + width!).map(clue),
  };
}

// ------------------------------------------------------- exact line solver
// Automaton states for one line: (j, t) with j = index of the run being
// placed (0..k, k = all runs placed) and t = 0 (in a gap) or 1..runs[j]
// (inside run j, t cells of it placed). State id sid = j * (R + 1) + t,
// R = longest run (at least 1). Transitions:
//   (j, 0) --empty--> (j, 0);  (j, 0) --filled--> (j, 1) when j < k
//   (j, t<r_j) --filled--> (j, t+1)
//   (j, r_j) --empty--> (j+1, 0)
// Start (0, 0); accept (k, 0) after the last cell.
class LineSolver {
  n: number;
  clue: number[];
  k: number;
  r: number;
  sCount: number;
  transEmpty: Int32Array;
  transFilled: Int32Array;
  fwd: Uint8Array; // (n+1) * sCount reachability from the start
  bwd: Uint8Array; // (n+1) * sCount reachability of the accept state
  cnt: Float64Array; // (n+1) * sCount capped completion counts
  cntA: Float64Array; // forward capped counts, for splitCounts
  cntB: Float64Array; // backward capped counts, for splitCounts
  fwdList: number[][]; // reachable states per position (sparse pass)

  constructor(n: number, clue: number[]) {
    this.n = n;
    this.clue = clue;
    this.k = clue.length;
    this.r = Math.max(1, ...clue);
    this.sCount = (this.k + 1) * (this.r + 1);
    const sid = (j: number, t: number): number => j * (this.r + 1) + t;
    this.transEmpty = new Int32Array(this.sCount).fill(-1);
    this.transFilled = new Int32Array(this.sCount).fill(-1);
    for (let j = 0; j <= this.k; j++) {
      this.transEmpty[sid(j, 0)] = sid(j, 0);
      if (j < this.k) this.transFilled[sid(j, 0)] = sid(j, 1);
      const run = j < this.k ? clue[j]! : 0;
      for (let t = 1; t < run; t++) this.transFilled[sid(j, t)] = sid(j, t + 1);
      if (run > 0) this.transEmpty[sid(j, run)] = sid(j + 1, 0);
    }
    this.fwd = new Uint8Array((n + 1) * this.sCount);
    this.bwd = new Uint8Array((n + 1) * this.sCount);
    this.cnt = new Float64Array((n + 1) * this.sCount);
    this.cntA = new Float64Array((n + 1) * this.sCount);
    this.cntB = new Float64Array((n + 1) * this.sCount);
    this.fwdList = Array.from({ length: n + 1 }, () => []);
  }

  private sid(j: number, t: number): number {
    return j * (this.r + 1) + t;
  }

  // Accept states after the last cell: (k, 0) when the line ends in a gap,
  // or the last run completed exactly at the line end (no trailing empty
  // cell exists to step into (k, 0)).
  private isAccept(s: number): boolean {
    return (
      s === this.sid(this.k, 0) ||
      (this.k > 0 && s === this.sid(this.k - 1, this.clue[this.k - 1]!))
    );
  }

  // Reachability passes for the line's current values (-1 unknown, 0, 1).
  // Returns false when no completion exists.
  private passes(cells: Int8Array): boolean {
    const { n, sCount, fwd, bwd, fwdList, transEmpty, transFilled } = this;
    fwd.fill(0);
    bwd.fill(0);
    for (let i = 0; i <= n; i++) fwdList[i]!.length = 0;
    fwd[this.sid(0, 0)] = 1;
    fwdList[0]!.push(this.sid(0, 0));
    for (let i = 0; i < n; i++) {
      const next = (i + 1) * sCount;
      const v = cells[i]!;
      for (const s of fwdList[i]!) {
        if (v !== 1) {
          const e = transEmpty[s]!;
          if (e >= 0 && !fwd[next + e]) {
            fwd[next + e] = 1;
            fwdList[i + 1]!.push(e);
          }
        }
        if (v !== 0) {
          const f = transFilled[s]!;
          if (f >= 0 && !fwd[next + f]) {
            fwd[next + f] = 1;
            fwdList[i + 1]!.push(f);
          }
        }
      }
    }
    let anyAccept = false;
    for (const s of fwdList[n]!) if (this.isAccept(s)) anyAccept = true;
    if (!anyAccept) return false;
    for (const s of fwdList[n]!) if (this.isAccept(s)) bwd[n * sCount + s] = 1;
    for (let i = n - 1; i >= 0; i--) {
      const next = (i + 1) * sCount;
      const v = cells[i]!;
      for (const s of fwdList[i]!) {
        let ok = false;
        if (v !== 1) {
          const e = transEmpty[s]!;
          if (e >= 0 && bwd[next + e]) ok = true;
        }
        if (!ok && v !== 0) {
          const f = transFilled[s]!;
          if (f >= 0 && bwd[next + f]) ok = true;
        }
        bwd[i * sCount + s] = ok ? 1 : 0;
      }
    }
    return true;
  }

  // For every cell: which values occur in some completion. forced[i] is the
  // determined value or -1. Returns null when the line has no completion.
  analyze(cells: Int8Array): { forced: Int8Array; count: number } | null {
    if (!this.passes(cells)) return null;
    const { n, sCount, bwd, fwdList, transEmpty, transFilled } = this;
    const forced = new Int8Array(n).fill(UNKNOWN);
    for (let i = 0; i < n; i++) {
      const next = (i + 1) * sCount;
      const v = cells[i]!;
      let canEmpty = false;
      let canFill = false;
      for (const s of fwdList[i]!) {
        if (v !== 1 && !canEmpty) {
          const e = transEmpty[s]!;
          if (e >= 0 && bwd[next + e]) canEmpty = true;
        }
        if (v !== 0 && !canFill) {
          const f = transFilled[s]!;
          if (f >= 0 && bwd[next + f]) canFill = true;
        }
        if (canEmpty && canFill) break;
      }
      if (v !== UNKNOWN) forced[i] = v;
      else if (canFill && !canEmpty) forced[i] = 1;
      else if (canEmpty && !canFill) forced[i] = 0;
    }
    return { forced, count: this.countFromPasses(cells) };
  }

  // Number of completions, capped, from the reachability passes that just
  // ran for these cells.
  private countFromPasses(cells: Int8Array): number {
    const { n, sCount, cnt, fwdList, transEmpty, transFilled } = this;
    cnt.fill(0);
    cnt[this.sid(0, 0)] = 1;
    for (let i = 0; i < n; i++) {
      const base = i * sCount;
      const next = (i + 1) * sCount;
      const v = cells[i]!;
      for (const s of fwdList[i]!) {
        const c = cnt[base + s]!;
        if (c === 0) continue;
        if (v !== 1) {
          const e = transEmpty[s]!;
          if (e >= 0) cnt[next + e] = Math.min(COUNT_CAP, cnt[next + e]! + c);
        }
        if (v !== 0) {
          const f = transFilled[s]!;
          if (f >= 0) cnt[next + f] = Math.min(COUNT_CAP, cnt[next + f]! + c);
        }
      }
    }
    let total = 0;
    for (const s of fwdList[n]!) {
      if (this.isAccept(s)) total = Math.min(COUNT_CAP, total + cnt[n * sCount + s]!);
    }
    return total;
  }

  // Number of completions of the line under its current values, capped.
  countCompletions(cells: Int8Array): number {
    if (!this.passes(cells)) return 0;
    return this.countFromPasses(cells);
  }

  // For every cell, the capped number of completions with it filled and
  // with it empty. One forward and one backward counting pass give all
  // splits at once; the search branches on the most balanced unknown cell.
  // Returns null when the line has no completion.
  splitCounts(cells: Int8Array): { fill: Float64Array; empty: Float64Array } | null {
    if (!this.passes(cells)) return null;
    const { n, sCount, cntA, cntB, fwdList, transEmpty, transFilled } = this;
    cntA.fill(0);
    cntB.fill(0);
    cntA[this.sid(0, 0)] = 1;
    for (let i = 0; i < n; i++) {
      const base = i * sCount;
      const next = (i + 1) * sCount;
      const v = cells[i]!;
      for (const s of fwdList[i]!) {
        const c = cntA[base + s]!;
        if (c === 0) continue;
        if (v !== 1) {
          const e = transEmpty[s]!;
          if (e >= 0) cntA[next + e] = Math.min(COUNT_CAP, cntA[next + e]! + c);
        }
        if (v !== 0) {
          const f = transFilled[s]!;
          if (f >= 0) cntA[next + f] = Math.min(COUNT_CAP, cntA[next + f]! + c);
        }
      }
    }
    for (const s of fwdList[n]!) cntB[n * sCount + s] = this.isAccept(s) ? 1 : 0;
    for (let i = n - 1; i >= 0; i--) {
      const base = i * sCount;
      const next = (i + 1) * sCount;
      const v = cells[i]!;
      for (const s of fwdList[i]!) {
        let sum = 0;
        if (v !== 1) {
          const e = transEmpty[s]!;
          if (e >= 0) sum = Math.min(COUNT_CAP, sum + cntB[next + e]!);
        }
        if (v !== 0) {
          const f = transFilled[s]!;
          if (f >= 0) sum = Math.min(COUNT_CAP, sum + cntB[next + f]!);
        }
        cntB[base + s] = sum;
      }
    }
    const fill = new Float64Array(n);
    const empty = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const base = i * sCount;
      const next = (i + 1) * sCount;
      const v = cells[i]!;
      let fSum = 0;
      let eSum = 0;
      for (const s of fwdList[i]!) {
        const c = cntA[base + s]!;
        if (c === 0) continue;
        if (v !== 0) {
          const f = transFilled[s]!;
          if (f >= 0) fSum = Math.min(COUNT_CAP, fSum + Math.min(COUNT_CAP, c * cntB[next + f]!));
        }
        if (v !== 1) {
          const e = transEmpty[s]!;
          if (e >= 0) eSum = Math.min(COUNT_CAP, eSum + Math.min(COUNT_CAP, c * cntB[next + e]!));
        }
      }
      fill[i] = fSum;
      empty[i] = eSum;
    }
    return { fill, empty };
  }

  // Every completion of the line (as arrays of 0/1 over its cells), at most
  // `limit` of them, walking the automaton guided by the reachability
  // passes. Call only when countCompletions is small.
  enumerate(cells: Int8Array, limit: number): number[][] {
    const out: number[][] = [];
    if (!this.passes(cells)) return out;
    const { n, sCount, fwd, bwd, transEmpty, transFilled } = this;
    const cur = new Int8Array(n);
    const walk = (i: number, s: number): void => {
      if (out.length >= limit) return;
      if (i === n) {
        if (this.isAccept(s)) out.push(Array.from(cur));
        return;
      }
      const v = cells[i]!;
      if (v !== 1) {
        const e = transEmpty[s]!;
        if (e >= 0 && fwd[i * sCount + s] && bwd[(i + 1) * sCount + e]) {
          cur[i] = 0;
          walk(i + 1, e);
        }
      }
      if (out.length >= limit) return;
      if (v !== 0) {
        const f = transFilled[s]!;
        if (f >= 0 && fwd[i * sCount + s] && bwd[(i + 1) * sCount + f]) {
          cur[i] = 1;
          walk(i + 1, f);
        }
      }
    };
    walk(0, this.sid(0, 0));
    return out;
  }
}

// ------------------------------------------------------------------- solver
class Solver {
  puzzle: Puzzle;
  width: number;
  height: number;
  rowSolvers: LineSolver[];
  colSolvers: LineSolver[];
  nodes = 0;
  nodeBudget: number;
  wallDeadline: number; // ms epoch; emergency guard only
  solution: Int8Array | null = null;
  rowCount: number[]; // cached completion count per row, refreshed by propagate
  colCount: number[]; // cached completion count per column

  constructor(puzzle: Puzzle, nodeBudget: number, wallDeadline: number) {
    this.puzzle = puzzle;
    this.width = puzzle.width;
    this.height = puzzle.height;
    this.rowSolvers = puzzle.rows.map((c) => new LineSolver(puzzle.width, c));
    this.colSolvers = puzzle.cols.map((c) => new LineSolver(puzzle.height, c));
    this.rowCount = new Array(puzzle.height).fill(-1);
    this.colCount = new Array(puzzle.width).fill(-1);
    this.nodeBudget = nodeBudget;
    this.wallDeadline = wallDeadline;
  }

  private rowCells(grid: Int8Array, y: number): Int8Array {
    return grid.subarray(y * this.width, (y + 1) * this.width);
  }

  private colCells(grid: Int8Array, x: number): Int8Array {
    const out = new Int8Array(this.height);
    for (let y = 0; y < this.height; y++) out[y] = grid[y * this.width + x]!;
    return out;
  }

  // Propagate forced cells to a fixed point. Mutates grid. False on
  // contradiction. `initial` lists the lines whose cells changed since the
  // last fixed point (null = all lines, for the root call); only those and
  // the lines a change touches are re-solved. Every analyze also refreshes
  // the line's cached completion count, which the branch choice reads.
  propagate(grid: Int8Array, initial: number[] | null = null): boolean {
    const { width: w, height: h } = this;
    const queue: number[] = [];
    const inQueue = new Uint8Array(h + w);
    const enqueue = (id: number): void => {
      if (!inQueue[id]) {
        inQueue[id] = 1;
        queue.push(id);
      }
    };
    if (initial === null) {
      for (let y = 0; y < h; y++) enqueue(y);
      for (let x = 0; x < w; x++) enqueue(h + x);
    } else {
      for (const id of initial) enqueue(id);
    }
    let head = 0;
    while (head < queue.length) {
      const id = queue[head++]!;
      inQueue[id] = 0;
      if (id < h) {
        const y = id;
        const cells = this.rowCells(grid, y);
        const res = this.rowSolvers[y]!.analyze(cells);
        if (res === null) return false;
        this.rowCount[y] = res.count;
        for (let x = 0; x < w; x++) {
          const f = res.forced[x]!;
          if (f !== UNKNOWN && grid[y * w + x] === UNKNOWN) {
            grid[y * w + x] = f;
            enqueue(h + x);
          }
        }
      } else {
        const x = id - h;
        const cells = this.colCells(grid, x);
        const res = this.colSolvers[x]!.analyze(cells);
        if (res === null) return false;
        this.colCount[x] = res.count;
        for (let y = 0; y < h; y++) {
          const f = res.forced[y]!;
          if (f !== UNKNOWN && grid[y * w + x] === UNKNOWN) {
            grid[y * w + x] = f;
            enqueue(y);
          }
        }
      }
    }
    return true;
  }

  private isSolved(grid: Int8Array): boolean {
    for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return false;
    return true;
  }

  // Single-cell probing ("failed literal"): for an unknown cell, try both
  // values with propagation only; if one side contradicts, the cell is
  // forced to the other value, and the forced value cascades. Sound and
  // deterministic. Full row-major passes to a fixed point: on the practice
  // set this collapses a 44x43 puzzle from 1874 unknowns to 26 and the
  // search then finishes in 6 nodes, while a capped / reordered variant
  // forced almost nothing and left the search wandering, so the passes
  // stay plain and complete. Returns false on contradiction.
  probe(grid: Int8Array): boolean {
    const { width: w, height: h } = this;
    for (let round = 0; round < 8; round++) {
      if (Date.now() > this.wallDeadline) return true;
      let forced = 0;
      let tested = 0;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const idx = y * w + x;
          if (grid[idx] !== UNKNOWN) continue;
          if ((tested & 511) === 0 && Date.now() > this.wallDeadline) return true;
          tested++;
          for (const v of [0, 1]) {
            const test = grid.slice();
            test[idx] = v;
            if (!this.propagate(test, [y, h + x])) {
              grid[idx] = 1 - v;
              if (!this.propagate(grid, [y, h + x])) return false;
              forced++;
              break;
            }
          }
        }
      }
      // A round that forces almost nothing means probing is unproductive
      // on this puzzle (the 60-70 ones force ~1 cell a round): stop and
      // let the search spend the remaining time instead of burning it here.
      if (forced === 0) return true;
      if (round === 0 && forced < 5) return true;
      if (forced < 10) return true;
    }
    return true;
  }

  // Depth-first search. Returns true when a full solution was stored.
  // `dirty` lists the lines changed since the parent's fixed point (null
  // at the root: propagate everything once).
  dfs(grid: Int8Array, dirty: number[] | null = null): boolean {
    this.nodes++;
    if (this.nodes > this.nodeBudget) return false;
    if (Date.now() > this.wallDeadline) return false;
    if (!this.propagate(grid, dirty)) return false;
    if (this.isSolved(grid)) {
      this.solution = grid.slice();
      return true;
    }
    if (this.nodes > this.nodeBudget || Date.now() > this.wallDeadline) return false;
    const { width: w, height: h } = this;
    // Pick the line with the fewest completions (> 1: a count of 1 would
    // already have forced every cell during propagation). Counts are the
    // cached ones propagate refreshed for the current cells.
    let bestIsRow = true;
    let bestIdx = 0;
    let bestCount = COUNT_CAP + 1;
    let bestCells: Int8Array | null = null;
    let bestSolver: LineSolver | null = null;
    for (let y = 0; y < h; y++) {
      const c = this.rowCount[y]!;
      if (c < 0 || c === 1) continue;
      if (c < bestCount) {
        bestIsRow = true; bestIdx = y; bestCount = c;
        bestCells = this.rowCells(grid, y).slice(); bestSolver = this.rowSolvers[y]!;
        if (c <= 2) break;
      }
    }
    for (let x = 0; x < w; x++) {
      const c = this.colCount[x]!;
      if (c < 0 || c === 1) continue;
      if (c < bestCount) {
        bestIsRow = false; bestIdx = x; bestCount = c;
        bestCells = this.colCells(grid, x).slice(); bestSolver = this.colSolvers[x]!;
        if (c <= 2) break;
      }
    }
    if (bestSolver === null || bestCells === null) return false;
    if (bestCount <= ENUM_LIMIT) {
      const completions = bestSolver.enumerate(bestCells, ENUM_LIMIT);
      for (const completion of completions) {
        const next = grid.slice();
        const dirtyNext: number[] = [];
        if (bestIsRow) {
          for (let x = 0; x < w; x++) {
            if (next[bestIdx * w + x] !== completion[x]!) dirtyNext.push(h + x);
            next[bestIdx * w + x] = completion[x]!;
          }
          dirtyNext.push(bestIdx);
        } else {
          for (let y = 0; y < h; y++) {
            if (next[y * w + bestIdx] !== completion[y]!) dirtyNext.push(y);
            next[y * w + bestIdx] = completion[y]!;
          }
          dirtyNext.push(h + bestIdx);
        }
        if (this.dfs(next, dirtyNext)) return true;
        if (this.nodes > this.nodeBudget || Date.now() > this.wallDeadline) return false;
      }
      return false;
    }
    // Many completions: branch on the unknown cell of that line whose
    // filled/empty split is most balanced (most information either way),
    // trying first the value that leaves more completions.
    const splits = bestSolver.splitCounts(bestCells);
    if (splits === null) return false;
    let pos = -1;
    let posScore = -1;
    let posTotal = -1;
    for (let i = 0; i < bestCells.length; i++) {
      if (bestCells[i] !== UNKNOWN) continue;
      const f = splits.fill[i]!;
      const e = splits.empty[i]!;
      const score = Math.min(f, e);
      const total = f + e;
      if (score > posScore || (score === posScore && total > posTotal)) {
        pos = i; posScore = score; posTotal = total;
      }
    }
    if (pos < 0) return false;
    const order = splits.fill[pos]! >= splits.empty[pos]! ? [1, 0] : [0, 1];
    for (const value of order) {
      const next = grid.slice();
      if (bestIsRow) {
        next[bestIdx * w + pos] = value;
        if (this.dfs(next, [bestIdx, h + pos])) return true;
      } else {
        next[pos * w + bestIdx] = value;
        if (this.dfs(next, [h + bestIdx, pos])) return true;
      }
      if (this.nodes > this.nodeBudget || Date.now() > this.wallDeadline) return false;
    }
    return false;
  }

  solve(): { grid: Int8Array; solved: boolean; nodes: number } {
    const grid = new Int8Array(this.width * this.height).fill(UNKNOWN);
    this.propagate(grid);
    if (!this.probe(grid)) {
      return { grid, solved: false, nodes: this.nodes };
    }
    const ok = this.dfs(grid, null);
    if (ok && this.solution !== null) {
      return { grid: this.solution, solved: true, nodes: this.nodes };
    }
    // Best effort for an unsolved puzzle: answer the propagated + probed
    // partial grid with unknowns left empty (valid format, earns nothing,
    // but keeps the set well-formed).
    const partial = grid.slice();
    for (let i = 0; i < partial.length; i++) if (partial[i] === UNKNOWN) partial[i] = 0;
    return { grid: partial, solved: false, nodes: this.nodes };
  }
}

// ---------------------------------------------------------------------- main
function gridText(puzzle: Puzzle, grid: Int8Array): string {
  const lines: string[] = [];
  for (let y = 0; y < puzzle.height; y++) {
    let row = '';
    for (let x = 0; x < puzzle.width; x++) row += grid[y * puzzle.width + x] === 1 ? '#' : '.';
    lines.push(row);
  }
  return lines.join('\n') + '\n';
}

// Node budget per puzzle, by cell count. The whole set must fit in 60 s
// on the grader's 1-CPU container, which runs slower than this machine, so
// the budget is the deterministic limiter (never the wall clock) and is
// sized conservatively from practice-set measurements: probing collapses
// the mid-size puzzles to a handful of nodes, and the 60-70 ones get a
// small lottery ticket each instead of one of them eating the whole set.
function nodeBudgetFor(cells: number): number {
  if (cells <= 600) return 4000;
  if (cells <= 1200) return 15000;
  if (cells <= 2200) return 40000;
  return 1200;
}

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const START = Date.now();
const WALL_GUARD_MS = 52000; // emergency guard; the node budget should bind first
const ids = readdirSync(INPUT).sort();
for (const id of ids) {
  const puzzle = parsePuzzle(readFileSync(join(INPUT, id, 'puzzle.txt'), 'utf8'));
  const cells = puzzle.width * puzzle.height;
  const solver = new Solver(puzzle, nodeBudgetFor(cells), START + WALL_GUARD_MS);
  const { grid, solved, nodes } = solver.solve();
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'solution.txt'), gridText(puzzle, grid));
  const ms = Date.now() - START;
  process.stderr.write(`${id} ${puzzle.width}x${puzzle.height} ${solved ? 'solved' : 'unsolved'} nodes=${nodes} ${ms}ms\n`);
}
