'use strict';

// Outlook exposes minute-resolution timestamps. Remember which displayed minutes a
// successful scan actually accepted, including the real cutoff of a delayed check.
class EmailCoverage {
  constructor() { this.minutes = new Set(); }

  record(start, end) {
    const last = Math.floor(end / 60000);
    for (const minute of this.minutes) if (minute < last - 120) this.minutes.delete(minute);
    for (let minute = Math.max(last - 120, Math.ceil(start / 60000)); minute < last; minute++) {
      this.minutes.add(minute);
    }
  }

  covers(hourBoundary, shiftStart = hourBoundary - 3600000) {
    const end = Math.floor(hourBoundary / 60000);
    const first = Math.max(end - 60, Math.floor(shiftStart / 60000));
    if (first >= end) return false;
    for (let minute = first; minute < end; minute++) {
      if (!this.minutes.has(minute)) return false;
    }
    return true;
  }
}

module.exports = EmailCoverage;
