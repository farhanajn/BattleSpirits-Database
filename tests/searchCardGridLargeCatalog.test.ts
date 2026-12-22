import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BattleSpiritsCard } from '../src/types/card.ts';
import type { ConsolidatedCardGroup } from '../src/utils/reprintConsolidation.ts';
import { SearchCardGrid } from '../src/components/SearchCardGrid.tsx';
import { markWikiImageLoaded } from '../src/utils/wikiImageClient.ts';

const TEST_FIXTURE_ART = '/test-fixture-art.png';
markWikiImageLoaded(TEST_FIXTURE_ART);

function makeGroup(idx: number): ConsolidatedCardGroup {
  const id = `bs01-test-${idx}`;
  const card: BattleSpiritsCard = {
    id,
    cardNumber: `BS01-${String(idx).padStart(3, '0')}`,
    name: `Test Card ${idx}`,
    jpName: `テストカード${idx}`,
    color: 'Red',
    type: 'Spirit',
    rarity: 'C',
    setCode: 'BS01',
    setName: 'BS01',
    formats: ['Standard', 'Eternal'],
    blockIcon: 'A',
    cost: 3,
    reduction: { Red: 1 },
    symbols: { Red: 1 },
    families: ['Terra Dragon'],
    effects: [],
    keywords: [],
    flavorText: '',
    illustrator: '',
    artworkImage: TEST_FIXTURE_ART,
    artworkStatus: 'verified',
    artworkVerified: true,
    artVariant: 'dragon',
    wikiUrl: '',
    rulings: [],
  };

  return {
    canonicalId: id,
    canonicalCard: card,
    printings: [
      {
        card,
        cardId: id,
        setCode: card.setCode,
        setName: card.setName,
        cardNumber: card.cardNumber,
        rarity: card.rarity,
        formats: card.formats,
        isRevival: false,
        releaseDateLabel: '',
        releaseSortKey: idx,
        isCanonicalOriginal: true,
      },
    ],
    printingIds: [id],
    setCodes: [card.setCode],
    cardNumbers: [card.cardNumber],
  };
}

function makeGroups(count: number): ConsolidatedCardGroup[] {
  const out: ConsolidatedCardGroup[] = new Array(count);
  for (let i = 0; i < count; i++) out[i] = makeGroup(i + 1);
  return out;
}

function installMinimalDom() {
  class FakeNode {
    nodeType: number;
    tagName: string;
    nodeName: string;
    childNodes: FakeNode[] = [];
    parentNode: FakeNode | null = null;
    attributes: Record<string, string> = {};
    style: Record<string, string> = {};
    listeners: Record<string, Array<(evt?: unknown) => void>> = {};
    textContentValue = '';
    ownerDocument: unknown = null;
    dataset: Record<string, string> = {};
    className = '';
    id = '';
    disabled = false;
    hidden = false;

    constructor(nodeType: number, tagName: string, docRef: unknown) {
      this.nodeType = nodeType;
      this.tagName = tagName;
      this.nodeName = tagName;
      this.ownerDocument = docRef;
    }

    get children() {
      return this.childNodes.filter((c) => c.nodeType === 1);
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? this.parentNode.childNodes[idx + 1] || null : null;
    }
    appendChild(child: FakeNode) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore(child: FakeNode, refNode: FakeNode | null) {
      if (!refNode) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(refNode);
      child.parentNode = this;
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild(child: FakeNode) {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    setAttribute(k: string, v: unknown) {
      const s = String(v);
      this.attributes[k] = s;
      if (k === 'class') this.className = s;
      if (k === 'id') this.id = s;
      if (k === 'hidden') this.hidden = true;
    }
    setAttributeNS(_ns: string | null, k: string, v: unknown) {
      this.setAttribute(k, v);
    }
    getAttribute(k: string) {
      if (k === 'class') return this.className || null;
      if (k === 'hidden') return this.hidden ? '' : null;
      return this.attributes[k] ?? null;
    }
    removeAttribute(k: string) {
      delete this.attributes[k];
      if (k === 'class') this.className = '';
      if (k === 'hidden') this.hidden = false;
    }
    hasAttribute(k: string) {
      return k === 'hidden' ? this.hidden : k in this.attributes;
    }
    addEventListener(type: string, fn: (evt?: unknown) => void) {
      (this.listeners[type] ||= []).push(fn);
    }
    removeEventListener(type: string, fn: (evt?: unknown) => void) {
      if (this.listeners[type]) this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
    }
    dispatchEvent(evt: { type: string; bubbles?: boolean; target?: unknown }) {
      const eventObj: Record<string, unknown> = {
        ...evt,
        target: evt.target ?? this,
        currentTarget: this,
        stopPropagation: () => {},
        preventDefault: () => {},
      };
      let cursor: FakeNode | null = this;
      while (cursor) {
        eventObj.currentTarget = cursor;
        for (const fn of cursor.listeners[evt.type] || []) fn(eventObj);
        if (evt.bubbles === false) break;
        cursor = cursor.parentNode;
      }
      return true;
    }
    set textContent(v: string) {
      this.textContentValue = String(v);
      this.childNodes = [];
    }
    get textContent(): string {
      return this.nodeType === 3 || this.childNodes.length === 0
        ? this.textContentValue
        : this.childNodes.map((c) => c.textContent).join('');
    }
    set nodeValue(v: string | null) {
      this.textContentValue = v == null ? '' : String(v);
    }
    get nodeValue() {
      return this.textContentValue;
    }
    getBoundingClientRect() {
      return { top: 0, left: 0, right: 320, bottom: 200, width: 320, height: 200 };
    }
    findAll(pred: (n: FakeNode) => boolean): FakeNode[] {
      const out: FakeNode[] = [];
      const walk = (n: FakeNode) => {
        if (pred(n)) out.push(n);
        for (const c of n.childNodes) walk(c);
      };
      walk(this);
      return out;
    }
  }

  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const trackedSetTimeout = (cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = globalThis.setTimeout(() => {
      activeTimers.delete(id);
      cb(...args);
    }, ms);
    activeTimers.add(id);
    return id;
  };
  const trackedClearTimeout = (id: ReturnType<typeof setTimeout>) => {
    activeTimers.delete(id);
    globalThis.clearTimeout(id);
  };

  const fakeDoc: Record<string, unknown> = {
    nodeType: 9,
    createElement(tag: string) {
      return new FakeNode(1, tag.toUpperCase(), fakeDoc);
    },
    createElementNS(_ns: string, tag: string) {
      return new FakeNode(1, tag.toUpperCase(), fakeDoc);
    },
    createTextNode(text: string) {
      const n = new FakeNode(3, '#text', fakeDoc);
      n.textContentValue = text;
      return n;
    },
    createComment(text: string) {
      const n = new FakeNode(8, '#comment', fakeDoc);
      n.textContentValue = text;
      return n;
    },
    addEventListener() {},
    removeEventListener() {},
  };

  const fakeWindow = {
    document: fakeDoc,
    event: undefined as unknown,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    addEventListener() {},
    removeEventListener() {},
    HTMLIFrameElement: FakeNode,
    HTMLElement: FakeNode,
    SVGElement: FakeNode,
    Element: FakeNode,
  };
  fakeDoc.defaultView = fakeWindow;

  const prevWindow = globalThis.window;
  const prevDoc = globalThis.document;
  const prevIO = globalThis.IntersectionObserver;
  const prevRO = globalThis.ResizeObserver;
  const prevHTMLElement = globalThis.HTMLElement;
  const prevHTMLIFrameElement = globalThis.HTMLIFrameElement;

  class NoopObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }

  const rootContainer = new FakeNode(1, 'DIV', fakeDoc);
  fakeDoc.body = rootContainer;
  (globalThis as Record<string, unknown>).document = fakeDoc;
  (globalThis as Record<string, unknown>).window = fakeWindow;
  (globalThis as Record<string, unknown>).IntersectionObserver = NoopObserver;
  (globalThis as Record<string, unknown>).ResizeObserver = NoopObserver;
  (globalThis as Record<string, unknown>).HTMLElement = FakeNode;
  (globalThis as Record<string, unknown>).HTMLIFrameElement = FakeNode;

  return {
    rootContainer,
    cleanup() {
      for (const id of activeTimers) globalThis.clearTimeout(id);
      activeTimers.clear();
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).document = prevDoc;
      (globalThis as Record<string, unknown>).IntersectionObserver = prevIO;
      (globalThis as Record<string, unknown>).ResizeObserver = prevRO;
      (globalThis as Record<string, unknown>).HTMLElement = prevHTMLElement;
      (globalThis as Record<string, unknown>).HTMLIFrameElement = prevHTMLIFrameElement;
    },
  };
}

test('SearchCardGrid safely caps Show All expansion to +240 cards for large 13,718-group catalogs', async () => {
  const groups = makeGroups(13718);
  const html = renderToStaticMarkup(
    React.createElement(SearchCardGrid, {
      groups,
      prefetchCards: groups.map((g) => g.canonicalCard),
      matchedPrintingByCanonicalId: {},
      matchedSideByCanonicalId: {},
      activeDeckQtyMap: {},
      isActive: true,
      effectiveWikiQuery: '',
      wikiSearchLoading: false,
      uniqueWikiPreviewGroups: [],
      uniqueWikiPreviewCount: 0,
      isAdmin: false,
      adminLoading: false,
      onSelectCard: () => {},
      onAddToDeck: () => {},
      onRunWikiSearch: () => {},
      onNotify: () => {},
    })
  );

  assert.ok(html.includes('Showing 48 of 13718 matching cards'));
  assert.ok(html.includes('Show +240 more'), 'Expected safe +240 top expand label');
  assert.ok(html.includes('Load +240 More'), 'Expected safe +240 bottom expand label');
  assert.ok(!html.includes('Show all 13718'), 'Must not offer unbounded Show all 13718');
  assert.ok(!html.includes('Show All (13718)'), 'Must not offer unbounded Show All (13718)');

  const env = installMinimalDom();
  const root = createRoot(env.rootContainer as unknown as Element);
  try {
    flushSync(() => {
      root.render(
        React.createElement(SearchCardGrid, {
          groups,
          prefetchCards: groups.map((g) => g.canonicalCard),
          matchedPrintingByCanonicalId: {},
          matchedSideByCanonicalId: {},
          activeDeckQtyMap: {},
          isActive: false,
          effectiveWikiQuery: '',
          wikiSearchLoading: false,
          uniqueWikiPreviewGroups: [],
          uniqueWikiPreviewCount: 0,
          isAdmin: false,
          adminLoading: false,
          onSelectCard: () => {},
          onAddToDeck: () => {},
          onRunWikiSearch: () => {},
          onNotify: () => {},
        })
      );
    });

    assert.equal(env.rootContainer.findAll((n) => n.tagName === 'ARTICLE').length, 48);

    const expandBtn = env.rootContainer.findAll(
      (n) => n.tagName === 'BUTTON' && n.textContent.includes('Load +240 More')
    )[0];
    assert.ok(expandBtn, 'Expected Load +240 More button');

    flushSync(() => {
      expandBtn.dispatchEvent({ type: 'click', bubbles: true });
    });

    assert.equal(
      env.rootContainer.findAll((n) => n.tagName === 'ARTICLE').length,
      288,
      'Clicking Load +240 More must mount 48 + 240 = 288 cards, not 13,718'
    );

    flushSync(() => {
      expandBtn.dispatchEvent({ type: 'click', bubbles: true });
    });

    assert.equal(
      env.rootContainer.findAll((n) => n.tagName === 'ARTICLE').length,
      528,
      'Second click must continue incrementally (288 + 240 = 528) so all cards remain reachable'
    );
  } finally {
    flushSync(() => root.unmount());
    await new Promise((r) => setTimeout(r, 20));
    env.cleanup();
  }
});

test('SearchCardGrid preserves single-click Show all when filtered results are <= 240 cards', async () => {
  const groups = makeGroups(120);
  const env = installMinimalDom();
  const root = createRoot(env.rootContainer as unknown as Element);
  try {
    flushSync(() => {
      root.render(
        React.createElement(SearchCardGrid, {
          groups,
          prefetchCards: groups.map((g) => g.canonicalCard),
          matchedPrintingByCanonicalId: {},
          matchedSideByCanonicalId: {},
          activeDeckQtyMap: {},
          isActive: false,
          effectiveWikiQuery: '',
          wikiSearchLoading: false,
          uniqueWikiPreviewGroups: [],
          uniqueWikiPreviewCount: 0,
          isAdmin: false,
          adminLoading: false,
          onSelectCard: () => {},
          onAddToDeck: () => {},
          onRunWikiSearch: () => {},
          onNotify: () => {},
        })
      );
    });

    const showAllBtn = env.rootContainer.findAll(
      (n) => n.tagName === 'BUTTON' && n.textContent.trim() === 'Show All (120)'
    )[0];
    assert.ok(showAllBtn, 'Expected Show All (120) button when results <= 240');

    flushSync(() => {
      showAllBtn.dispatchEvent({ type: 'click', bubbles: true });
    });

    assert.equal(
      env.rootContainer.findAll((n) => n.tagName === 'ARTICLE').length,
      120,
      'Clicking Show All (120) should render all 120 cards'
    );
  } finally {
    flushSync(() => root.unmount());
    await new Promise((r) => setTimeout(r, 20));
    env.cleanup();
  }
});
