import { diffWordsWithSpace } from "diff";

export interface OffsetRange {
  from: number;
  to: number;
}

export interface ProposalPart {
  text: string;
  added: boolean;
}

export interface TextDiff {
  /** Ranges of the original text that the proposal removes, as offsets into it. */
  removed: OffsetRange[];
  /** The proposal, split into unchanged and added runs. */
  parts: ProposalPart[];
}

/** Word-level diff between the text in the note and the proposed replacement. */
export function diffText(original: string, proposal: string): TextDiff {
  const removed: OffsetRange[] = [];
  const parts: ProposalPart[] = [];
  let offset = 0;
  for (const change of diffWordsWithSpace(original, proposal)) {
    if (change.removed) {
      removed.push({ from: offset, to: offset + change.value.length });
      offset += change.value.length;
    } else if (change.added) {
      parts.push({ text: change.value, added: true });
    } else {
      parts.push({ text: change.value, added: false });
      offset += change.value.length;
    }
  }
  return { removed: mergeRanges(removed), parts: mergeParts(parts) };
}

function mergeRanges(ranges: OffsetRange[]): OffsetRange[] {
  const merged: OffsetRange[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last?.to === range.from) last.to = range.to;
    else merged.push({ ...range });
  }
  return merged;
}

function mergeParts(parts: ProposalPart[]): ProposalPart[] {
  const merged: ProposalPart[] = [];
  for (const part of parts) {
    const last = merged[merged.length - 1];
    if (last?.added === part.added) last.text += part.text;
    else merged.push({ ...part });
  }
  return merged;
}
