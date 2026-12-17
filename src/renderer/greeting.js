(function attachGreeting(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) {
    module.exports = api;
  } else {
    root.TokenRouterGreeting = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function buildGreeting() {
  'use strict';

  /**
   * Greeting for the New Year badge, based on the computer's local date:
   * December — upcoming holiday, January — holiday already passed, otherwise
   * no greeting. An invalid date yields an empty string.
   */
  function newYearGreeting(date) {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
    const month = date.getMonth();
    if (month === 11) return 'С наступающим Новым годом!';
    if (month === 0) return 'С наступившим Новым годом!';
    return '';
  }

  return { newYearGreeting };
});
