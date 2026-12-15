/**
 * jsdom does no layout, and lacks the Range measuring methods CodeMirror calls
 * when it measures the editor. Empty results are enough for these tests.
 */
if (typeof Range !== "undefined") {
  const rect = { x: 0, y: 0, top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 };
  const domRect = { ...rect, toJSON: () => rect } as DOMRect;
  Range.prototype.getClientRects = () => {
    const list: DOMRect[] = [];
    return Object.assign(list, {
      item: (index: number) => list[index] ?? null,
    });
  };
  Range.prototype.getBoundingClientRect = () => domRect;
}
