'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { newYearGreeting } = require('../src/renderer/greeting');

test('newYearGreeting says "upcoming" in December', () => {
  assert.equal(newYearGreeting(new Date(2026, 11, 16, 12, 0, 0)), 'С наступающим Новым годом!');
  assert.equal(newYearGreeting(new Date(2026, 11, 1, 0, 0, 0)), 'С наступающим Новым годом!');
  assert.equal(newYearGreeting(new Date(2026, 11, 31, 23, 59, 59)), 'С наступающим Новым годом!');
});

test('newYearGreeting says "arrived" in January', () => {
  assert.equal(newYearGreeting(new Date(2027, 0, 1, 0, 0, 0)), 'С наступившим Новым годом!');
  assert.equal(newYearGreeting(new Date(2027, 0, 7, 9, 30, 0)), 'С наступившим Новым годом!');
  assert.equal(newYearGreeting(new Date(2027, 0, 31, 23, 59, 59)), 'С наступившим Новым годом!');
});

test('newYearGreeting is empty outside the holiday season', () => {
  assert.equal(newYearGreeting(new Date(2026, 1, 1, 12, 0, 0)), '');
  assert.equal(newYearGreeting(new Date(2026, 5, 15, 12, 0, 0)), '');
  assert.equal(newYearGreeting(new Date(2026, 10, 30, 12, 0, 0)), '');
});

test('newYearGreeting tolerates invalid input', () => {
  assert.equal(newYearGreeting(null), '');
  assert.equal(newYearGreeting(undefined), '');
  assert.equal(newYearGreeting('2026-12-16'), '');
  assert.equal(newYearGreeting(new Date(NaN)), '');
});
