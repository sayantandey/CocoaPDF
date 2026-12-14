// Keep this comparison independent of the writer. A valid incremental prefix
// alone does not establish that the newest xref resolves the same page tree.
const catalogKeys = ['AcroForm', 'StructTreeRoot', 'MarkInfo', 'PageLabels', 'Names', 'Dests',
  'Outlines', 'OpenAction', 'OCProperties', 'Metadata', 'Lang', 'ViewerPreferences'];
const pageKeys = ['StructParents', 'Tabs', 'AA', 'Metadata', 'UserUnit', 'PieceInfo'];

function values(lib, dict, keys) {
  return keys.map((key) => dict.get(lib.PDFName.of(key))?.toString() ?? null);
}

function pageRecord(lib, page, turn) {
  const box = ({ x, y, width, height }) => [x, y, width, height];
  return [
    page.ref.toString(), box(page.getMediaBox()), box(page.getCropBox()),
    (page.getRotation().angle + turn + 360) % 360,
    values(lib, page.node, pageKeys),
    page.node.Annots()?.asArray().map((annot) => annot.toString()) ?? [],
  ];
}

export function structuralRecord(lib, doc, pages, draft) {
  const records = draft
    ? draft.map(({ source, turn }) => pageRecord(lib, pages[source - 1], turn))
    : pages.map((page) => pageRecord(lib, page, 0));
  return JSON.stringify([doc.context.trailerInfo.Root.toString(), values(lib, doc.catalog, catalogKeys), records]);
}

// After pruning the page tree, an outline, destination, form, link or tagged
// element can still point to a discarded page. Traverse reachable objects only.
export function hasOrphanPage(lib, doc, removed) {
  const pending = [doc.catalog];
  const visited = new Set();
  const discarded = new Set(removed.map((page) => page.ref.toString()));
  let remaining = 500000;
  while (pending.length) {
    if (--remaining < 0) throw new Error('The PDF has too many references to verify page removal.');
    const entry = pending.pop();
    if (entry instanceof lib.PDFRef && discarded.has(entry.toString())) return true;
    const object = doc.context.lookup(entry);
    if (!object || visited.has(object)) continue;
    visited.add(object);
    if (object instanceof lib.PDFStream) pending.push(object.dict);
    if (object instanceof lib.PDFDict || object instanceof lib.PDFArray) {
      const children = object instanceof lib.PDFDict ? object.values() : object.asArray();
      if (children.length + pending.length > remaining) throw new Error('Too many PDF references.');
      for (const child of children) pending.push(child);
    }
  }
  return false;
}
