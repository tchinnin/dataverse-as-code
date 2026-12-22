/** Unified diff with the choices of Python's `difflib`, so a reviewed diff reads the same. */

type Opcode = ['equal' | 'replace' | 'delete' | 'insert', number, number, number, number];
type Match = [number, number, number];

class SequenceMatcher {
  private readonly a: readonly string[];
  private readonly b: readonly string[];
  private readonly positions = new Map<string, number[]>();

  constructor(a: readonly string[], b: readonly string[]) {
    this.a = a;
    this.b = b;
    b.forEach((line, i) => {
      const at = this.positions.get(line);
      if (at) at.push(i);
      else this.positions.set(line, [i]);
    });
    if (b.length >= 200) {
      // Lines repeated too often don't start a match.
      const limit = Math.floor(b.length / 100) + 1;
      for (const [line, at] of [...this.positions]) if (at.length > limit) this.positions.delete(line);
    }
  }

  private longest(alo: number, ahi: number, blo: number, bhi: number): Match {
    const { a, b } = this;
    let [i, j, size]: Match = [alo, blo, 0];
    let lengths = new Map<number, number>();
    for (let x = alo; x < ahi; x++) {
      const next = new Map<number, number>();
      for (const y of this.positions.get(a[x] ?? '') ?? []) {
        if (y < blo) continue;
        if (y >= bhi) break;
        const k = (lengths.get(y - 1) ?? 0) + 1;
        next.set(y, k);
        if (k > size) [i, j, size] = [x - k + 1, y - k + 1, k];
      }
      lengths = next;
    }
    while (i > alo && j > blo && a[i - 1] === b[j - 1]) [i, j, size] = [i - 1, j - 1, size + 1];
    while (i + size < ahi && j + size < bhi && a[i + size] === b[j + size]) size++;
    return [i, j, size];
  }

  private matches(): Match[] {
    const found: Match[] = [];
    const queue: [number, number, number, number][] = [[0, this.a.length, 0, this.b.length]];
    for (let next = queue.pop(); next; next = queue.pop()) {
      const [alo, ahi, blo, bhi] = next;
      const [i, j, k] = this.longest(alo, ahi, blo, bhi);
      if (!k) continue;
      found.push([i, j, k]);
      if (alo < i && blo < j) queue.push([alo, i, blo, j]);
      if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
    }
    found.sort((x, y) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]);
    const out: Match[] = [];
    for (const [i, j, k] of found) {
      const last = out.at(-1);
      if (last && last[0] + last[2] === i && last[1] + last[2] === j) last[2] += k;
      else out.push([i, j, k]);
    }
    out.push([this.a.length, this.b.length, 0]);
    return out;
  }

  private opcodes(): Opcode[] {
    const out: Opcode[] = [];
    let i = 0;
    let j = 0;
    for (const [ai, bj, size] of this.matches()) {
      if (i < ai && j < bj) out.push(['replace', i, ai, j, bj]);
      else if (i < ai) out.push(['delete', i, ai, j, bj]);
      else if (j < bj) out.push(['insert', i, ai, j, bj]);
      i = ai + size;
      j = bj + size;
      if (size) out.push(['equal', ai, i, bj, j]);
    }
    return out;
  }

  groups(n: number): Opcode[][] {
    const codes = this.opcodes();
    const first = codes[0];
    if (first?.[0] === 'equal') codes[0] = ['equal', Math.max(first[1], first[2] - n), first[2], Math.max(first[3], first[4] - n), first[4]];
    const last = codes.at(-1);
    if (last?.[0] === 'equal') codes[codes.length - 1] = ['equal', last[1], Math.min(last[2], last[1] + n), last[3], Math.min(last[4], last[3] + n)];
    const out: Opcode[][] = [];
    let group: Opcode[] = [];
    for (const [tag, start, i2, jstart, j2] of codes) {
      let i1 = start;
      let j1 = jstart;
      if (tag === 'equal' && i2 - i1 > 2 * n) {
        group.push([tag, i1, Math.min(i2, i1 + n), j1, Math.min(j2, j1 + n)]);
        out.push(group);
        group = [];
        i1 = Math.max(i1, i2 - n);
        j1 = Math.max(j1, j2 - n);
      }
      group.push([tag, i1, i2, j1, j2]);
    }
    if (group.length && !(group.length === 1 && group[0]?.[0] === 'equal')) out.push(group);
    return out;
  }
}

function range(start: number, stop: number): string {
  const size = stop - start;
  if (size === 1) return String(start + 1);
  return `${size ? start + 1 : start},${size}`;
}

/** The hunks of a unified diff, without the `---` / `+++` header. */
export function unifiedDiff(a: readonly string[], b: readonly string[], context: number): string[] {
  const out: string[] = [];
  for (const group of new SequenceMatcher(a, b).groups(context)) {
    const first = group[0];
    const last = group.at(-1);
    if (!first || !last) continue;
    out.push(`@@ -${range(first[1], last[2])} +${range(first[3], last[4])} @@`);
    for (const [tag, i1, i2, j1, j2] of group) {
      if (tag === 'equal') out.push(...a.slice(i1, i2).map((line) => ` ${line}`));
      else {
        out.push(...a.slice(i1, i2).map((line) => `-${line}`));
        out.push(...b.slice(j1, j2).map((line) => `+${line}`));
      }
    }
  }
  return out;
}
