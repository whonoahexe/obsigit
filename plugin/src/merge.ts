import { diff3Merge } from "node-diff3";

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
export function merge3(local: string, base: string, remote: string): MergeResult {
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
        out.push("<<<<<<< this device", ...a, "=======", ...b, ">>>>>>> other device");
      }
    }
  }
  return { text: out.join("\n"), conflict };
}
