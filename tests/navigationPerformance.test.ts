import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, describe } from 'node:test';
import React, { Profiler } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import type { IdTokenResult, User } from 'firebase/auth';
import { terminate } from 'firebase/firestore';
import { db } from '../src/firebase.ts';
import type { BattleSpiritsCard, Deck, ProductSet } from '../src/types/card.ts';
import { consolidateCatalogCards } from '../src/utils/reprintConsolidation.ts';
import {
  filterConsolidatedCatalogCards,
  INITIAL_FILTER_STATE,
} from '../src/utils/cardFilterNormalization.ts';
import { computeCanonicalSetReleaseRank } from '../src/utils/setChronology.ts';
import { normalizeSetIdentifier, synchronizeAndIndexSets } from '../src/utils/setMetadataSync.ts';
import { PRODUCT_SETS } from '../src/data/cards.ts';
import { markWikiImageLoaded } from '../src/utils/wikiImageClient.ts';
import { useAdmin } from '../src/hooks/useAdmin.ts';
import { CardArtwork } from '../src/components/CardArtwork.tsx';
import { CatalogMenuView } from '../src/components/CatalogMenuView.tsx';
import { SearchCardGrid } from '../src/components/SearchCardGrid.tsx';
import { DeckBuilderView } from '../src/components/DeckBuilderView.tsx';

type DomObserverRecord = {
  kind: 'io' | 'ro';
  disconnected: boolean;
  trigger?: (intersecting: boolean) => void;
};

function installTestDomEnv() {
  const createdNodes: unknown[] = [];
  const observerRecords: DomObserverRecord[] = [];
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  function trackedSetTimeout(cb: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) {
    const id = globalThis.setTimeout(() => {
      activeTimers.delete(id);
      cb(...args);
    }, ms);
    activeTimers.add(id);
    return id;
  }

  function trackedClearTimeout(id: ReturnType<typeof setTimeout>) {
    activeTimers.delete(id);
    globalThis.clearTimeout(id);
  }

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
    value = '';
    checked = false;
    disabled = false;
    hidden = false;
    className = '';
    id = '';
    src = '';
    alt = '';

    constructor(nodeType: number, tagName: string, docRef: unknown) {
      this.nodeType = nodeType;
      this.tagName = tagName;
      this.nodeName = tagName;
      this.ownerDocument = docRef;
      createdNodes.push(this);
    }

    get children() {
      return this.childNodes.filter((c) => c.nodeType === 1);
    }

    get options() {
      return this.childNodes.filter((c) => c.tagName === 'OPTION');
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

    setAttribute(key: string, val: unknown) {
      const str = String(val);
      this.attributes[key] = str;
      if (key === 'class') this.className = str;
      if (key === 'id') this.id = str;
      if (key === 'src') this.src = str;
      if (key === 'hidden') this.hidden = true;
    }

    setAttributeNS(_ns: string | null, key: string, val: unknown) {
      this.setAttribute(key, val);
    }

    getAttribute(key: string) {
      if (key === 'class') return this.className || null;
      if (key === 'hidden') return this.hidden ? '' : null;
      return this.attributes[key] ?? null;
    }

    removeAttribute(key: string) {
      delete this.attributes[key];
      if (key === 'hidden') this.hidden = false;
      if (key === 'class') this.className = '';
    }

    hasAttribute(key: string) {
      if (key === 'hidden') return this.hidden;
      return key in this.attributes;
    }

    addEventListener(type: string, fn: (evt?: unknown) => void) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    }

    removeEventListener(type: string, fn: (evt?: unknown) => void) {
      if (!this.listeners[type]) return;
      this.listeners[type] = this.listeners[type].filter((f) => f !== fn);
    }

    dispatchEvent(evt: { type: string; bubbles?: boolean; target?: unknown; currentTarget?: unknown; stopPropagation?: () => void; preventDefault?: () => void }) {
      const eventObj: Record<string, unknown> = {
        ...evt,
        target: evt.target ?? this,
        currentTarget: this,
        stopPropagation: evt.stopPropagation ?? (() => {}),
        preventDefault: evt.preventDefault ?? (() => {}),
      };
      let cursor: FakeNode | null = this;
      while (cursor) {
        eventObj.currentTarget = cursor;
        for (const fn of cursor.listeners[evt.type] || []) {
          fn(eventObj);
        }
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
      if (this.nodeType === 3) return this.textContentValue;
      return this.childNodes.map((c) => c.textContent).join('');
    }

    get nodeValue(): string {
      return this.textContentValue;
    }

    set nodeValue(v: string | null) {
      this.textContentValue = v == null ? '' : String(v);
    }

    getBoundingClientRect() {
      return { top: 0, left: 0, right: 320, bottom: 200, width: 320, height: 200 };
    }

    getBBox() {
      return { x: 0, y: 0, width: 100, height: 100 };
    }

    focus() {}
    scrollIntoView() {}
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    querySelector(selector: string): FakeNode | null {
      return this.querySelectorAll(selector)[0] || null;
    }
    querySelectorAll(selector: string): FakeNode[] {
      const s = selector.trim();
      if (s.startsWith('.')) {
        return this.getElementsByClassName(s.slice(1));
      }
      const targetTag = /^[a-zA-Z0-9_-]+$/.test(s) ? s.toUpperCase() : null;
      return this.findAll((n) => (targetTag ? n.tagName === targetTag : false));
    }
    getElementsByClassName(cls: string): FakeNode[] {
      return this.findAll((n) => (n.className || '').split(/\s+/).includes(cls));
    }
    getElementsByTagName(tag: string): FakeNode[] {
      const upper = tag.toUpperCase();
      return this.findAll((n) => n.tagName === upper);
    }
    findAll(pred: (n: FakeNode) => boolean): FakeNode[] {
      const out: FakeNode[] = [];
      const walk = (n: FakeNode) => {
        if (pred(n)) out.push(n);
        for (const child of n.childNodes) walk(child);
      };
      walk(this);
      return out;
    }
  }

  class FakeHTMLElement extends FakeNode {}
  class FakeHTMLIFrameElement extends FakeHTMLElement {}

  const fakeDoc: Record<string, unknown> = {
    nodeType: 9,
    createElement(tag: string) {
      return new FakeHTMLElement(1, tag.toUpperCase(), fakeDoc);
    },
    createElementNS(_ns: string, tag: string) {
      return new FakeHTMLElement(1, tag.toUpperCase(), fakeDoc);
    },
    createTextNode(text: string) {
      const n = new FakeNode(3, '#text', fakeDoc);
      n.textContentValue = String(text);
      return n;
    },
    createComment(text: string) {
      const n = new FakeNode(8, '#comment', fakeDoc);
      n.textContentValue = String(text);
      return n;
    },
    addEventListener() {},
    removeEventListener() {},
    querySelector() {
      return null;
    },
    getElementById() {
      return null;
    },
  };

  const fakeWin: Record<string, unknown> = {
    document: fakeDoc,
    navigator: { onLine: false, userAgent: 'node-test' },
    HTMLElement: FakeHTMLElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Node: FakeNode,
    location: { search: '', pathname: '/', hash: '' },
    history: { replaceState() {}, pushState() {} },
    scrollY: 0,
    scrollTo(_opts: unknown) {},
    addEventListener() {},
    removeEventListener() {},
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    requestIdleCallback: (cb: () => void) => trackedSetTimeout(cb, 0),
    cancelIdleCallback: (id: ReturnType<typeof setTimeout>) => trackedClearTimeout(id),
    getComputedStyle: () => ({
      fontSize: '12px',
      letterSpacing: '0px',
      fontFamily: 'sans-serif',
      getPropertyValue: () => '',
    }),
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    },
  };
  fakeDoc.defaultView = fakeWin;
  fakeDoc.body = new FakeHTMLElement(1, 'BODY', fakeDoc);
  fakeDoc.documentElement = new FakeHTMLElement(1, 'HTML', fakeDoc);

  class FakeIntersectionObserver {
    record: DomObserverRecord;
    constructor(cb: (entries: Array<{ isIntersecting: boolean; intersectionRatio: number }>) => void) {
      const rec: DomObserverRecord = {
        kind: 'io',
        disconnected: false,
        trigger: (intersecting: boolean) => {
          cb([{ isIntersecting: intersecting, intersectionRatio: intersecting ? 1 : 0 }]);
        },
      };
      this.record = rec;
      observerRecords.push(rec);
    }
    observe() {}
    unobserve() {}
    disconnect() {
      this.record.disconnected = true;
    }
  }

  class FakeResizeObserver {
    record: DomObserverRecord;
    constructor() {
      const rec: DomObserverRecord = { kind: 'ro', disconnected: false };
      this.record = rec;
      observerRecords.push(rec);
    }
    observe() {}
    unobserve() {}
    disconnect() {
      this.record.disconnected = true;
    }
  }

  const propKeys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLIFrameElement',
    'Node',
    'IntersectionObserver',
    'ResizeObserver',
  ] as const;

  const prevDescriptors: Record<string, PropertyDescriptor | undefined> = {};
  for (const key of propKeys) {
    prevDescriptors[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  }

  const fakeValues: Record<string, unknown> = {
    window: fakeWin,
    document: fakeDoc,
    navigator: fakeWin.navigator,
    HTMLElement: FakeHTMLElement,
    HTMLIFrameElement: FakeHTMLIFrameElement,
    Node: FakeNode,
    IntersectionObserver: FakeIntersectionObserver,
    ResizeObserver: FakeResizeObserver,
  };

  for (const [key, value] of Object.entries(fakeValues)) {
    Object.defineProperty(globalThis, key, {
      value,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }

  return {
    fakeDoc,
    FakeNode,
    createdNodes,
    observerRecords,
    createContainer() {
      return new FakeHTMLElement(1, 'DIV', fakeDoc);
    },
    restore() {
      for (const id of activeTimers) globalThis.clearTimeout(id);
      activeTimers.clear();
      for (const key of propKeys) {
        const desc = prevDescriptors[key];
        if (desc) {
          Object.defineProperty(globalThis, key, desc);
        } else {
          delete (globalThis as Record<string, unknown>)[key];
        }
      }
    },
  };
}

function loadRealCatalogForPerfTest() {
  const rawJson = JSON.parse(
    fs.readFileSync(path.resolve(process.cwd(), 'public/cards.json'), 'utf8')
  ) as { cards: BattleSpiritsCard[]; sets?: ProductSet[] };
  const allCards = rawJson.cards;
  const cardsById: Record<string, BattleSpiritsCard> = {};
  for (const c of allCards) cardsById[c.id] = c;
  const synced = synchronizeAndIndexSets(
    [PRODUCT_SETS, Array.isArray(rawJson.sets) ? rawJson.sets : []],
    allCards
  );
  const releaseRankBySetCode = new Map<string, number>();
  const total = synced.sets.length;
  synced.sets.forEach((s, idx) => {
    const rank = computeCanonicalSetReleaseRank(s.setCode, s, Math.max(0, total - idx));
    releaseRankBySetCode.set(s.setCode.toUpperCase(), rank);
    const norm = normalizeSetIdentifier(s.setCode);
    if (norm) releaseRankBySetCode.set(norm, rank);
  });
  const knownSetCodes = new Set<string>(['TOKENS', 'REVIVAL']);
  for (const code of synced.byCode.keys()) knownSetCodes.add(code);
  const consolidated = consolidateCatalogCards(allCards, synced.sets);
  const filtered = filterConsolidatedCatalogCards(consolidated, INITIAL_FILTER_STATE, {
    knownSetCodes,
    indexedSetDirectory: synced,
    setLookupByCode: synced.byCode,
    releaseRankBySetCode,
    preserveRequestedSort: true,
  });
  return { allCards, cardsById, synced, consolidated, filtered };
}

function makeTestUser(overrides: {
  uid: string;
  email: string;
  emailVerified?: boolean;
  claims?: Record<string, unknown>;
  onTokenCall?: () => void;
}): User {
  return {
    uid: overrides.uid,
    email: overrides.email,
    emailVerified: overrides.emailVerified ?? true,
    isAnonymous: false,
    displayName: 'Perf Tester',
    photoURL: '',
    getIdToken: async () => 'token',
    getIdTokenResult: async () => {
      overrides.onTokenCall?.();
      return {
        token: 'token',
        expirationTime: new Date(Date.now() + 3600_000).toISOString(),
        authTime: new Date().toISOString(),
        issuedAtTime: new Date().toISOString(),
        signInProvider: 'google.com',
        signInSecondFactor: null,
        claims: {
          email: overrides.email,
          email_verified: overrides.emailVerified ?? true,
          ...(overrides.claims ?? {}),
        },
      } as unknown as IdTokenResult;
    },
  } as unknown as User;
}

describe('Navigation Performance, Keep-Alive & Progressive Rendering', () => {
  after(async () => {
    await terminate(db).catch(() => {});
  });

  test('SearchCardGrid caps initial DOM render to 48 cards, loads more cleanly, and isolates hover prefetch updates (0 grid/card re-renders)', () => {
    const dom = installTestDomEnv();
    try {
      const { filtered } = loadRealCatalogForPerfTest();
      assert.ok(filtered.groups.length > 2000, 'Expected full catalog with >2000 groups');

      const container = dom.createContainer();
      const root = createRoot(container as unknown as HTMLElement);
      let gridMounts = 0;
      let gridUpdates = 0;
      const onSelect = () => {};
      const onAdd = () => {};
      const onWiki = () => {};
      const onNotify = () => {};

      flushSync(() => {
        root.render(
          React.createElement(
            Profiler,
            {
              id: 'search-grid',
              onRender: (_id, phase) => {
                if (phase === 'mount') gridMounts++;
                else gridUpdates++;
              },
            },
            React.createElement(SearchCardGrid, {
              groups: filtered.groups,
              prefetchCards: filtered.cards,
              matchedPrintingByCanonicalId: filtered.matchedPrintingIdByCanonicalId,
              matchedSideByCanonicalId: filtered.matchedSideByCanonicalId,
              activeDeckQtyMap: {},
              isActive: true,
              effectiveWikiQuery: '',
              wikiSearchLoading: false,
              uniqueWikiPreviewGroups: [],
              uniqueWikiPreviewCount: 0,
              isAdmin: false,
              adminLoading: false,
              onSelectCard: onSelect,
              onAddToDeck: onAdd,
              onRunWikiSearch: onWiki,
              onNotify,
            })
          )
        );
      });

      const renderedCards = container.findAll((n) => n.tagName === 'ARTICLE');
      assert.equal(
        renderedCards.length,
        48,
        `SearchCardGrid should initially render exactly 48 cards, got ${renderedCards.length}`
      );
      assert.equal(gridMounts, 1);
      assert.equal(gridUpdates, 0);

      // Hovering cards updates only isolated SearchPrefetchMonitor, NOT SearchCardGrid!
      const gridUpdatesBeforeHover = gridUpdates;
      for (const targetIdx of [4, 15, 28, 41]) {
        const cardArticle = renderedCards[targetIdx];
        assert.ok(cardArticle);
        flushSync(() => {
          cardArticle.dispatchEvent({ type: 'mouseover', bubbles: true });
        });
      }
      assert.equal(
        gridUpdates,
        gridUpdatesBeforeHover,
        'Hovering cards in SearchCardGrid must trigger ZERO re-renders of SearchCardGrid or sibling cards'
      );

      // Load More Cards reveals +48 incrementally
      const loadMoreBtn = container.findAll(
        (n) => n.tagName === 'BUTTON' && n.textContent.includes('Load More Cards')
      )[0];
      assert.ok(loadMoreBtn, 'Expected Load More Cards button when groups > 48');
      flushSync(() => {
        loadMoreBtn.dispatchEvent({ type: 'click', bubbles: true });
      });

      const expandedCards = container.findAll((n) => n.tagName === 'ARTICLE');
      assert.equal(
        expandedCards.length,
        96,
        `Clicking Load More Cards should render 96 cards, got ${expandedCards.length}`
      );

      flushSync(() => {
        root.unmount();
      });
    } finally {
      dom.restore();
    }
  });

  test('CatalogMenuView caps initial All Product Sets Directory to 48 entries across list/grid modes', () => {
    const dom = installTestDomEnv();
    try {
      const { allCards, cardsById, synced } = loadRealCatalogForPerfTest();

      assert.ok(synced.sets.length > 250, 'Expected full set directory with >250 sets');

      const container = dom.createContainer();
      const root = createRoot(container as unknown as HTMLElement);
      flushSync(() => {
        root.render(
          React.createElement(CatalogMenuView, {
            productSets: synced.sets,
            cards: allCards,
            cardsById,
            activeDeckQtyMap: {},
            activeFormat: 'All',
            sharedFeaturedMode: 'latest',
            rotationNowMs: Date.now(),
            isActive: true,
            onChangeFormat: () => {},
            onOpenSetInSearch: () => {},
            onOpenSearch: () => {},
            onSelectCard: () => {},
            onAddToDeck: () => {},
          })
        );
      });

      const showMoreSetsBtns = container.findAll(
        (n) => n.tagName === 'BUTTON' && n.textContent.includes('Show More Sets')
      );
      assert.equal(showMoreSetsBtns.length, 1, 'Expected progressive Show More Sets control in list mode');
      const expectedDirectoryCount = synced.sets.length;
      assert.ok(
        showMoreSetsBtns[0].textContent.includes(`${expectedDirectoryCount - 48} remaining`),
        `Expected initial slice to leave ${expectedDirectoryCount - 48} sets remaining, got "${showMoreSetsBtns[0].textContent}"`
      );

      flushSync(() => {
        showMoreSetsBtns[0].dispatchEvent({ type: 'click', bubbles: true });
      });

      const showMoreAfterClick = container.findAll(
        (n) => n.tagName === 'BUTTON' && n.textContent.includes('Show More Sets')
      );
      assert.ok(
        showMoreAfterClick[0]?.textContent.includes(`${expectedDirectoryCount - 96} remaining`),
        `Show More Sets should advance directory limit from 48 to 96, got "${showMoreAfterClick[0]?.textContent}"`
      );

      flushSync(() => {
        root.unmount();
      });
    } finally {
      dom.restore();
    }
  });

  test('Keep-alive tab switching mounts Home, Search, and Deck Builder once (0 remounts across repeat round-trips) and DeckBuilder reuses allCards prop', () => {
    const dom = installTestDomEnv();
    try {
      const { allCards, cardsById, synced, filtered } = loadRealCatalogForPerfTest();

      const sampleDecks: Deck[] = [
        {
          id: 'perf-deck-1',
          name: 'Perf Verification Deck',
          format: 'Eternal',
          archetype: 'Test',
          updatedAt: '2026-12-01',
          entries: [{ cardId: allCards[0].id, quantity: 3 }],
        },
      ];
      const emptyMap: Record<string, number> = {};
      const emptyPreviewGroups: typeof filtered.groups = [];

      const lifecycle: Record<'catalog' | 'search' | 'decks', { mounts: number; unmounts: number; renders: number }> = {
        catalog: { mounts: 0, unmounts: 0, renders: 0 },
        search: { mounts: 0, unmounts: 0, renders: 0 },
        decks: { mounts: 0, unmounts: 0, renders: 0 },
      };

      const MountTracker: React.FC<{ tab: 'catalog' | 'search' | 'decks' }> = ({ tab }) => {
        React.useEffect(() => {
          lifecycle[tab].mounts += 1;
          return () => {
            lifecycle[tab].unmounts += 1;
          };
        }, [tab]);
        return null;
      };

      const recordProfiler =
        (key: 'catalog' | 'search' | 'decks') => () => {
          lifecycle[key].renders += 1;
        };

      const MemoDeckWrapper = React.memo((props: React.ComponentProps<typeof DeckBuilderView>) =>
        React.createElement(
          Profiler,
          { id: 'decks-tab', onRender: recordProfiler('decks') },
          React.createElement(DeckBuilderView, props)
        )
      );

      const noop = () => {};
      const KeepAliveShell: React.FC<{
        activeTab: 'catalog' | 'search' | 'decks';
        visited: Record<'catalog' | 'search' | 'decks', boolean>;
      }> = ({ activeTab, visited }) =>
        React.createElement(
          'div',
          null,
          visited.catalog &&
            React.createElement(
              'div',
              { hidden: activeTab !== 'catalog', className: activeTab === 'catalog' ? '' : 'hidden' },
              React.createElement(MountTracker, { tab: 'catalog' }),
              React.createElement(
                Profiler,
                { id: 'catalog-tab', onRender: recordProfiler('catalog') },
                React.createElement(CatalogMenuView, {
                  productSets: synced.sets,
                  cards: allCards,
                  cardsById,
                  activeDeckQtyMap: emptyMap,
                  activeFormat: 'All',
                  sharedFeaturedMode: 'latest',
                  rotationNowMs: Date.now(),
                  isActive: activeTab === 'catalog',
                  onChangeFormat: noop,
                  onOpenSetInSearch: noop,
                  onOpenSearch: noop,
                  onSelectCard: noop,
                  onAddToDeck: noop,
                })
              )
            ),
          visited.search &&
            React.createElement(
              'div',
              { hidden: activeTab !== 'search', className: activeTab === 'search' ? '' : 'hidden' },
              React.createElement(MountTracker, { tab: 'search' }),
              React.createElement(
                Profiler,
                { id: 'search-tab', onRender: recordProfiler('search') },
                React.createElement(SearchCardGrid, {
                  groups: filtered.groups,
                  prefetchCards: filtered.cards,
                  matchedPrintingByCanonicalId: filtered.matchedPrintingIdByCanonicalId,
                  matchedSideByCanonicalId: filtered.matchedSideByCanonicalId,
                  activeDeckQtyMap: emptyMap,
                  isActive: activeTab === 'search',
                  effectiveWikiQuery: '',
                  wikiSearchLoading: false,
                  uniqueWikiPreviewGroups: emptyPreviewGroups,
                  uniqueWikiPreviewCount: 0,
                  isAdmin: false,
                  adminLoading: false,
                  onSelectCard: noop,
                  onAddToDeck: noop,
                  onRunWikiSearch: noop,
                  onNotify: noop,
                })
              )
            ),
          visited.decks &&
            React.createElement(
              'div',
              { hidden: activeTab !== 'decks', className: activeTab === 'decks' ? '' : 'hidden' },
              React.createElement(MountTracker, { tab: 'decks' }),
              React.createElement(MemoDeckWrapper, {
                decks: sampleDecks,
                activeDeckId: sampleDecks[0].id,
                cardsById,
                allCards,
                isActive: activeTab === 'decks',
                onSelectDeck: noop,
                onCreateDeck: noop,
                onChangeDeckFormat: noop,
                onRemoveIllegalCards: noop,
                onDeleteDeck: noop,
                onUpdateCardQty: noop,
                onImportDeckEntries: noop,
                onInspectCard: noop,
                onBrowseCatalog: noop,
              })
            )
        );

      const container = dom.createContainer();
      const root = createRoot(container as unknown as HTMLElement);
      const visited = { catalog: true, search: false, decks: false };

      const switchTo = (tab: 'catalog' | 'search' | 'decks') => {
        visited[tab] = true;
        flushSync(() => {
          root.render(React.createElement(KeepAliveShell, { activeTab: tab, visited: { ...visited } }));
        });
      };

      switchTo('catalog');
      switchTo('search');
      switchTo('decks');
      // Repeat round-trips back and forth
      switchTo('catalog');
      const decksRendersAtCatalog = lifecycle.decks.renders;
      switchTo('search');
      // Switching catalog -> search must NOT re-render DeckBuilderView because React.memo skips it when props stay unchanged
      assert.equal(
        lifecycle.decks.renders,
        decksRendersAtCatalog,
        'Inactive DeckBuilderView must not re-render during Catalog -> Search switch'
      );
      switchTo('decks');
      switchTo('catalog');
      switchTo('search');

      assert.equal(lifecycle.catalog.mounts, 1, 'CatalogMenuView must mount only once');
      assert.equal(lifecycle.catalog.unmounts, 0, 'CatalogMenuView must never unmount during tab switches');
      assert.equal(lifecycle.search.mounts, 1, 'SearchCardGrid must mount only once');
      assert.equal(lifecycle.search.unmounts, 0, 'SearchCardGrid must never unmount during tab switches');
      assert.equal(lifecycle.decks.mounts, 1, 'DeckBuilderView must mount only once');
      assert.equal(lifecycle.decks.unmounts, 0, 'DeckBuilderView must never unmount during tab switches');

      flushSync(() => {
        root.unmount();
      });
    } finally {
      dom.restore();
    }
  });

  test('CardArtwork initializes cached images immediately without spinner flicker and useAdmin deduplicates token checks across components while remaining fail-closed', async () => {
    const dom = installTestDomEnv();
    try {
      const sampleUrl = 'https://battle-spirits.fandom.com/wiki/Special:FilePath/BS77-X01.jpg';
      markWikiImageLoaded(sampleUrl);

      const artworkCard: BattleSpiritsCard = {
        id: 'perf-art-1',
        cardNumber: 'BS77-X01',
        name: 'Cached Test Dragon',
        jpName: 'テストドラゴン',
        color: 'Red',
        type: 'Spirit',
        cost: 6,
        families: ['Astral Dragon'],
        effects: [{ timing: 'LV1', text: 'Test effect' }],
        keywords: [],
        flavorText: '',
        illustrator: '',
        artworkImage: sampleUrl,
        artworkVerified: true,
        artVariant: 'dragon',
        setCode: 'BS77',
        setName: 'BS77',
        rarity: 'X',
        formats: ['Eternal'],
        blockIcon: 'Eternal',
        reduction: { Red: 3 },
        symbols: { Red: 1 },
        wikiUrl: '',
        rulings: [],
      };

      const container = dom.createContainer();
      const root = createRoot(container as unknown as HTMLElement);
      flushSync(() => {
        root.render(
          React.createElement(CardArtwork, {
            card: artworkCard,
            imageUrl: sampleUrl,
          })
        );
      });

      const imgs = container.findAll((n) => n.tagName === 'IMG');
      assert.equal(imgs.length, 1);
      assert.equal(
        imgs[0].className.includes('opacity-100'),
        true,
        `Cached CardArtwork should start visible (opacity-100), got className="${imgs[0].className}"`
      );
      assert.equal(
        imgs[0].className.includes('opacity-0'),
        false,
        'Cached CardArtwork must not start hidden at opacity-0'
      );

      // useAdmin deduplication + fail-closed switch check
      let tokenCalls = 0;
      const regularUser = makeTestUser({
        uid: 'perf-dedup-user-1',
        email: 'player-dedup@example.com',
        emailVerified: true,
        onTokenCall: () => {
          tokenCalls += 1;
        },
      });

      const results: Array<{ slot: string; isAdmin: boolean; loading: boolean }> = [];
      const Probe: React.FC<{ slot: string; user: User | null }> = ({ slot, user }) => {
        const state = useAdmin(user, true);
        results.push({ slot, isAdmin: state.isAdmin, loading: state.loading });
        return null;
      };

      flushSync(() => {
        root.render(
          React.createElement(
            React.Fragment,
            null,
            React.createElement(Probe, { slot: 'a', user: regularUser }),
            React.createElement(Probe, { slot: 'b', user: regularUser }),
            React.createElement(Probe, { slot: 'c', user: regularUser })
          )
        );
      });

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(
        tokenCalls,
        1,
        `Expected 3 concurrent useAdmin consumers for the same user to make 1 token call, got ${tokenCalls}`
      );
      assert.ok(
        results.every((r) => r.isAdmin === false),
        'Regular user must always resolve fail-closed to isAdmin: false'
      );

      // Logout immediately resets isAdmin: false & loading: false
      results.length = 0;
      flushSync(() => {
        root.render(React.createElement(Probe, { slot: 'logged-out', user: null }));
      });
      assert.deepEqual(results[results.length - 1], {
        slot: 'logged-out',
        isAdmin: false,
        loading: false,
      });

      flushSync(() => {
        root.unmount();
      });
      await new Promise((r) => setTimeout(r, 40));
    } finally {
      dom.restore();
    }
  });

  test('App.tsx source maintains keep-alive tab state, scroll preservation, idle chunk preloading, and shared allCardsList reuse', () => {
    const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    assert.ok(appSource.includes('visitedTabs'), 'App.tsx must track visitedTabs for keep-alive');
    assert.ok(appSource.includes('scrollYByTabRef'), 'App.tsx must preserve per-tab scrollY');
    assert.ok(appSource.includes('<SearchCardGrid'), 'App.tsx must render isolated SearchCardGrid');
    assert.ok(appSource.includes('allCards={allCardsList}'), 'App.tsx must pass memoized allCardsList to DeckBuilderView');
    assert.ok(appSource.includes('requestIdleCallback'), 'App.tsx must idle-preload lazy tab chunks');
    assert.equal(appSource.includes('const [searchAnchorIndex'), false, 'App.tsx must not hold searchAnchorIndex state');
  });
});
