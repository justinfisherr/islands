import test from 'node:test';
import assert from 'node:assert/strict';

import { LAPSED_DAYS, flattenWords, isRecentlyLapsed, pickRound, recentlyLapsedWords } from './select.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-05T12:00:00Z');
const daysAgo = (n) => new Date(NOW - n * DAY).toISOString().slice(0, 10);

const word = (term, extra = {}) => ({
  term,
  meaning: `${term} meaning`,
  example: `${term} example`,
  health: 0.5,
  lapses: 0,
  last_lapse: null,
  interval_days: 30,
  suspended: false,
  islandId: 'island-a',
  islandName: 'Island A',
  domainName: 'Domain',
  ...extra,
});

const deck = {
  domains: [
    {
      name: 'Domain',
      islands: [
        {
          id: 'island-a',
          name: 'Island A',
          words: [
            word('old-slip', { lapses: 1, last_lapse: daysAgo(20), health: 0.3 }),
            word('fresh-slip', { lapses: 2, last_lapse: daysAgo(1), health: 0.6 }),
            word('ancient-slip', { lapses: 4, last_lapse: daysAgo(400), health: 0.1 }),
            word('never-slips', { lapses: 0, health: 0.2 }),
            word('parked', { lapses: 3, last_lapse: daysAgo(2), suspended: true }),
            word('no-sentence', { lapses: 1, last_lapse: daysAgo(3), example: '' }),
            word('new-card', { lapses: 0, health: 0.02, interval_days: 0 }),
          ],
        },
      ],
    },
  ],
};

const words = flattenWords(deck);
const pick = (opts) => pickRound(words, [], { source: 'lapsed', now: NOW, ...opts }).map((w) => w.term);

test('a lapse is recent when its date is inside the window', () => {
  assert.equal(isRecentlyLapsed(word('a', { lapses: 1, last_lapse: daysAgo(1) }), NOW), true);
  assert.equal(isRecentlyLapsed(word('a', { lapses: 1, last_lapse: daysAgo(LAPSED_DAYS - 1) }), NOW), true);
  assert.equal(isRecentlyLapsed(word('a', { lapses: 1, last_lapse: daysAgo(31) }), NOW), false);
});

test('new, clean, suspended and sentence-less cards never count as lapsed', () => {
  const terms = recentlyLapsedWords(words, NOW).map((w) => w.term);
  assert.deepEqual(terms.sort(), ['fresh-slip', 'old-slip']);
});

test('without a lapse date, a short interval stands in for a fresh lapse', () => {
  assert.equal(isRecentlyLapsed(word('a', { lapses: 2, interval_days: 3 }), NOW), true);
  assert.equal(isRecentlyLapsed(word('a', { lapses: 2, interval_days: 40 }), NOW), false);
});

test('a lapsed round runs freshest slip first', () => {
  assert.deepEqual(pick().slice(0, 2), ['fresh-slip', 'old-slip']);
});

test('a lapsed round never reaches for a card that never slipped', () => {
  const terms = pick();
  assert.ok(!terms.includes('never-slips'));
  assert.ok(!terms.includes('new-card'));
});

test('weakest first still ranks by health, not lapse date', () => {
  const terms = pickRound(words, [], { source: 'weakest', now: NOW }).map((w) => w.term);
  assert.equal(terms[0], 'new-card');
});

test('a recently passed lapsed word is skipped until the pool runs short', () => {
  const history = [
    {
      attempts: [
        { term: 'fresh-slip', passed: true, created_at: new Date(NOW - DAY).toISOString() },
      ],
    },
  ];
  assert.equal(pickRound(words, history, { source: 'lapsed', now: NOW })[0].term, 'old-slip');
});