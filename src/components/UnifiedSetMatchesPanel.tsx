import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, Layers } from 'lucide-react';
import type { UnifiedMatchedSet } from '../utils/unifiedSearch.ts';

const INITIAL_VISIBLE_SETS = 6;

interface UnifiedSetMatchesPanelProps {
  query: string;
  matchedSets: UnifiedMatchedSet[];
  onSelectSet: (setCode: string) => void;
}

export const UnifiedSetMatchesPanel: React.FC<UnifiedSetMatchesPanelProps> = ({
  query,
  matchedSets,
  onSelectSet,
}) => {
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setExpanded(false);
  }, [query]);

  if (matchedSets.length === 0) return null;

  const hasOverflow = matchedSets.length > INITIAL_VISIBLE_SETS;
  const visibleSets = expanded ? matchedSets : matchedSets.slice(0, INITIAL_VISIBLE_SETS);

  return (
    <section
      aria-label="Matching expansions"
      className="bg-white border border-slate-200 rounded-2xl p-3 sm:p-4 space-y-2.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-2 min-w-0">
          <Layers className="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true" />
          <h2 className="text-xs font-bold text-slate-900">
            Matching Expansions
          </h2>
          <span className="font-mono text-[11px] text-slate-500 tabular-nums">
            ({matchedSets.length})
          </span>
        </div>

        {hasOverflow && (
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
            className="inline-flex items-center gap-1 min-h-[44px] px-2 -mr-2 rounded-lg text-[11px] font-semibold text-red-700 hover:bg-red-50 hover:underline cursor-pointer"
          >
            <span>
              {expanded
                ? 'Show fewer'
                : `Show all ${matchedSets.length} sets`}
            </span>
            {expanded ? (
              <ChevronUp className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
        {visibleSets.map(({ set, cardCount, hasStaticCards }) => (
          <button
            key={set.setCode}
            type="button"
            onClick={() => onSelectSet(set.setCode)}
            className="group text-left px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50/70 hover:bg-white hover:border-red-300 transition-colors cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-red-600"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-xs font-bold text-slate-900 group-hover:text-red-700 whitespace-nowrap">
                {set.setCode}
              </span>
              <span
                className={`text-[10px] font-semibold whitespace-nowrap ${
                  hasStaticCards ? 'text-slate-500' : 'text-indigo-700'
                }`}
              >
                {hasStaticCards ? `${cardCount} cards` : '0 offline · Wiki Live'}
              </span>
            </div>
            <p className="text-xs text-slate-600 truncate mt-0.5">
              {set.name}
            </p>
          </button>
        ))}
      </div>
    </section>
  );
};
