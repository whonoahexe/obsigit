import { diff3Merge, diffIndices } from "node-diff3";

export interface MergeResult {
  text: string;
  conflict: boolean;
}

// Line-based three-way merge of two edited copies of a note against their common ancestor.
//
// Edits to different parts of the note combine cleanly. When both sides only *added* lines at
// the same spot (the common case: two devices each appended a bullet), both additions are kept,
// this device's first. Only when both sides changed the same existing lines differently does it
// fall back to conflict markers, inline in the note, so there is never a separate conflict file.
export function merge3(local: string, base: string | null, remote: string): MergeResult {
  if (base === null) return merge2(local, remote);
  if (local === remote || remote === base) return { text: local, conflict: false };
  if (local === base) return { text: remote, conflict: false };

  const regions = diff3Merge(local.split("\n"), base.split("\n"), remote.split("\n"), {
    excludeFalseConflicts: true,
  });
  const out: string[] = [];
  let conflict = false;
  for (const r of regions) {
    if (r.ok) {
      out.push(...r.ok);
    } else if (r.conflict) {
      const { a, o, b } = r.conflict;
      if (o.length === 0) {
        out.push(...a, ...b);
      } else {
        conflict = true;
        out.push(...markers(a, b));
      }
    }
  }
  return { text: out.join("\n"), conflict };
}

// Merge two copies with no common ancestor: a first sync of a vault that is already on both
// devices, or the same note created on both. Matching lines are kept once and lines only one side
// has are kept. Where the two differ there is no telling an addition from an edit, so both versions
// go between markers, around just those lines.
function merge2(local: string, remote: string): MergeResult {
  const mine = local.split("\n");
  const out: string[] = [];
  let conflict = false;
  let pos = 0;
  for (const d of diffIndices(mine, remote.split("\n"))) {
    const [start, length] = d.buffer1;
    out.push(...mine.slice(pos, start));
    if (d.buffer1Content.length && d.buffer2Content.length) {
      conflict = true;
      out.push(...markers(d.buffer1Content, d.buffer2Content));
    } else {
      out.push(...d.buffer1Content, ...d.buffer2Content);
    }
    pos = start + length;
  }
  out.push(...mine.slice(pos));
  return { text: out.join("\n"), conflict };
}

const markers = (mine: string[], theirs: string[]) => [
  "<<<<<<< this device",
  ...mine,
  "=======",
  ...theirs,
  ">>>>>>> other device",
];
