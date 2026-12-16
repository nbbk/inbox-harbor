'use strict';
// Unified settings metadata (item 19): every owner-facing settings response
// carries the same `meta` shape so the admin UI and API consumers never have
// to guess where a value came from or when it takes effect.
//
//   source      'default' | 'site' | 'environment' | 'mixed' | 'unset'
//   defaults    the built-in default values (shape mirrors the setting)
//   updatedAt   ISO time of the last saved change, or null when never saved
//   effectiveAt ISO time from which the current values apply, or null when
//               they have always applied (defaults) / apply on next cycle
//   effect      'immediate' | 'next-cycle' | 'scheduled' | 'restart'
const SOURCES = new Set(['default', 'site', 'environment', 'mixed', 'unset']);
const EFFECTS = new Set(['immediate', 'next-cycle', 'scheduled', 'restart']);

function iso(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
}

function meta({ source = 'default', defaults = null, updatedAt = null, effectiveAt, effect = 'immediate' } = {}) {
  if (!SOURCES.has(source)) throw new Error('Unknown settings source: ' + source);
  if (!EFFECTS.has(effect)) throw new Error('Unknown settings effect: ' + effect);
  const updated = iso(updatedAt);
  return {
    source,
    defaults,
    updatedAt: updated,
    // Immediate settings apply from the moment they were saved; defaults
    // have no start time. Callers with a future start pass effectiveAt.
    effectiveAt: effectiveAt === undefined ? (effect === 'immediate' ? updated : null) : iso(effectiveAt),
    effect,
  };
}

module.exports = { meta, iso };
