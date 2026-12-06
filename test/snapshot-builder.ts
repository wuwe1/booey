// Snapshots built from a small page description, for unit tests: the answers to
// the capture calls, in the exact shape real
// Chromium sends (test/fixtures/capture holds recorded ones; test/capture.test.ts
// fails if this builder's shape drifts from them). A test can then never pass on
// a snapshot Chrome would not produce.

export type MockBox = [number, number, number, number];

export interface MockElement {
  tag: string;
  backend: number;
  attrs?: Record<string, string>;
  box?: MockBox;
  /** Has a JS click listener (Chrome's isClickable). */
  clickable?: boolean;
  inputValue?: string;
  children?: Array<MockElement | MockText>;
}

export interface MockText {
  text: string;
  backend: number;
  box?: MockBox;
}

export interface MockDocument {
  url: string;
  title: string;
  frameId: string;
  /** The <html> element; its children are head-less <body> content. */
  html: MockElement;
  width: number;
  height: number;
}

/** DOMSnapshot.captureSnapshot's result for one document, Chrome's column layout. */
export function captureSnapshotOf(doc: MockDocument): any {
  const strings: string[] = [];
  const idx = new Map<string, number>();
  const s = (v: string): number => {
    let i = idx.get(v);
    if (i === undefined) {
      i = strings.length;
      strings.push(v);
      idx.set(v, i);
    }
    return i;
  };
  const nodes = {
    parentIndex: [] as number[],
    nodeType: [] as number[],
    shadowRootType: { index: [] as number[], value: [] as number[] },
    nodeName: [] as number[],
    nodeValue: [] as number[],
    backendNodeId: [] as number[],
    attributes: [] as number[][],
    textValue: { index: [] as number[], value: [] as number[] },
    inputValue: { index: [] as number[], value: [] as number[] },
    inputChecked: { index: [] as number[] },
    optionSelected: { index: [] as number[] },
    contentDocumentIndex: { index: [] as number[], value: [] as number[] },
    pseudoType: { index: [] as number[], value: [] as number[] },
    pseudoIdentifier: { index: [] as number[], value: [] as number[] },
    isClickable: { index: [] as number[] },
    currentSourceURL: { index: [] as number[], value: [] as number[] },
    originURL: { index: [] as number[], value: [] as number[] },
  };
  const layout = {
    nodeIndex: [] as number[],
    styles: [] as number[][],
    bounds: [] as number[][],
    text: [] as number[],
    stackingContexts: { index: [] as number[] },
  };
  const visible = [s("visible"), s("1"), s("auto")];
  const add = (
    parent: number,
    type: number,
    name: string,
    value: string,
    backend: number,
  ): number => {
    const i = nodes.parentIndex.length;
    nodes.parentIndex.push(parent);
    nodes.nodeType.push(type);
    nodes.nodeName.push(s(name));
    nodes.nodeValue.push(value ? s(value) : -1);
    nodes.backendNodeId.push(backend);
    nodes.attributes.push([]);
    return i;
  };
  const lay = (i: number, box: MockBox, text = -1) => {
    layout.nodeIndex.push(i);
    layout.styles.push(visible);
    layout.bounds.push([...box]);
    layout.text.push(text);
  };
  const root = add(-1, 9, "#document", "", 1);
  lay(root, [0, 0, doc.width, doc.height]);
  add(root, 10, "html", "", 1000);
  const walk = (el: MockElement | MockText, parent: number): void => {
    if ("text" in el) {
      const i = add(parent, 3, "#text", el.text, el.backend);
      if (el.box) lay(i, el.box, s(el.text));
      return;
    }
    const i = add(parent, 1, el.tag.toUpperCase(), "", el.backend);
    nodes.attributes[i] = Object.entries(el.attrs ?? {}).flatMap(([k, v]) => [s(k), s(v)]);
    if (el.inputValue !== undefined) {
      nodes.inputValue.index.push(i);
      nodes.inputValue.value.push(s(el.inputValue));
    }
    if (el.clickable) nodes.isClickable.index.push(i);
    if (el.box) lay(i, el.box);
    for (const c of el.children ?? []) walk(c, i);
  };
  walk(doc.html, root);
  return {
    documents: [
      {
        documentURL: s(doc.url),
        title: s(doc.title),
        baseURL: s(doc.url),
        contentLanguage: -1,
        encodingName: s("UTF-8"),
        publicId: -1,
        systemId: -1,
        frameId: s(doc.frameId),
        nodes,
        layout,
        textBoxes: { layoutIndex: [], bounds: [], start: [], length: [] },
        scrollOffsetX: 0,
        scrollOffsetY: 0,
        contentWidth: doc.width,
        contentHeight: doc.height,
      },
    ],
    strings,
  };
}

/** Page.getLayoutMetrics, Chrome's field set; `scrollY` is the layout viewport's pageY. */
export function layoutMetricsOf(w: number, h: number, contentH: number, scrollY = 0): any {
  const viewport = { pageX: 0, pageY: scrollY, clientWidth: w, clientHeight: h };
  const visual = { offsetX: 0, offsetY: 0, ...viewport, scale: 1, zoom: 1 };
  const content = { x: 0, y: 0, width: w, height: contentH };
  return {
    layoutViewport: viewport,
    visualViewport: visual,
    contentSize: content,
    cssLayoutViewport: viewport,
    cssVisualViewport: visual,
    cssContentSize: content,
  };
}
