'use strict';

const axios = require('axios');
const {
  ROSTER_SLOTS,
  isValidIsoDate,
  getIstDateString,
  getMondayOfIsoDate,
  addDaysToIsoDate,
} = require('../db/database');

const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_DEFAULT_MODEL = 'openrouter/free';

let httpPostImpl = (url, data, config) => axios.post(url, data, config);

function setAiHttpPost(fn) {
  httpPostImpl = typeof fn === 'function' ? fn : ((url, data, config) => axios.post(url, data, config));
}

function resolveOpenRouterModel(model) {
  return String(model || process.env.AI_MODEL || OPENROUTER_DEFAULT_MODEL).trim() || OPENROUTER_DEFAULT_MODEL;
}

function extractJsonObject(rawText) {
  const text = String(rawText || '').trim();
  if (!text) throw new Error('AI returned an empty response.');
  const stripped = text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(stripped);
  } catch (_) {
    const start = stripped.indexOf('{');
    const end = stripped.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(stripped.slice(start, end + 1));
    }
    throw new Error('AI response was not valid JSON. Please try again.');
  }
}

async function callAiJsonCompletion({ model, apiKey, systemPrompt, userPrompt, maxTokens = 1200 }) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('OpenRouter API key is not configured in Settings.');
  }
  const cleanModel = resolveOpenRouterModel(model);
  const headers = {
    Authorization: `Bearer ${cleanKey}`,
    'Content-Type': 'application/json',
    'HTTP-Referer': (process.env.APP_URL || 'http://localhost:3000').trim(),
    'X-Title': 'Watch Desk',
  };

  const baseBody = {
    model: cleanModel,
    temperature: 0.1,
    max_tokens: maxTokens,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt },
    ],
  };

  const optimizedBody = {
    ...baseBody,
    response_format: { type: 'json_object' },
    provider: { sort: 'latency', allow_fallbacks: true },
    reasoning: { max_tokens: 128, exclude: true },
  };

  let resp;
  try {
    resp = await httpPostImpl(OPENROUTER_ENDPOINT, optimizedBody, { timeout: 25000, headers });
  } catch (err) {
    const status = err?.response?.status;
    // Some OpenRouter free/upstream models reject response_format, reasoning, or provider routing -> retry cleanly once
    if (status === 400 || status === 422) {
      try {
        resp = await httpPostImpl(OPENROUTER_ENDPOINT, baseBody, { timeout: 20000, headers });
      } catch (retryErr) {
        const apiMsg = retryErr?.response?.data?.error?.message;
        throw new Error(apiMsg || retryErr.message);
      }
    } else {
      const apiMsg = err?.response?.data?.error?.message;
      throw new Error(apiMsg || err.message);
    }
  }
  const msg = resp?.data?.choices?.[0]?.message || {};
  const content = msg.content || msg.reasoning || '';
  return extractJsonObject(content);
}

async function testAiConnection({ model, apiKey }) {
  const cleanModel = resolveOpenRouterModel(model);
  const parsed = await callAiJsonCompletion({
    model: cleanModel,
    apiKey,
    maxTokens: 64,
    systemPrompt: 'Return strictly valid JSON: {"ok": true}',
    userPrompt: 'Respond with {"ok": true}.',
  });
  if (!parsed || parsed.ok !== true) {
    throw new Error('OpenRouter responded but did not return expected JSON confirmation.');
  }
  return { ok: true, provider: 'openrouter', model: cleanModel };
}

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function buildTwoWeekSlots(baseDateInput = null) {
  const baseDate = baseDateInput && isValidIsoDate(baseDateInput) ? baseDateInput : getIstDateString();
  const currentWeekStart = getMondayOfIsoDate(baseDate);
  const nextWeekStart = addDaysToIsoDate(currentWeekStart, 7);

  const days = [];
  const slots = [];
  for (let i = 0; i < 14; i++) {
    const shiftDate = addDaysToIsoDate(currentWeekStart, i);
    const nextDate = addDaysToIsoDate(shiftDate, 1);
    const dayOfWeek = new Date(`${shiftDate}T00:00:00Z`).getUTCDay();
    const dayName = DAY_NAMES[dayOfWeek];
    const week = i < 7 ? 'current' : 'next';
    days.push({ shiftDate, nextDate, dayOfWeek, dayName, week });
    for (const slot of ROSTER_SLOTS) {
      slots.push({
        week,
        shiftDate,
        dayOfWeek,
        dayName,
        startTime: slot.startTime,
        endTime: slot.endTime,
        label: slot.label,
      });
    }
  }
  return { currentWeekStart, nextWeekStart, days, slots };
}

function validateAndBuildPreview({ rawAssignments = [], dutyEngineers = [], currentWeekStart, nextWeekStart, days, slots, summary = '', aiWarnings = [] }) {
  const byId = new Map(dutyEngineers.map((e) => [Number(e.id), e]));
  const byUsername = new Map(dutyEngineers.map((e) => [String(e.username || '').toLowerCase(), e]));
  const byName = new Map(dutyEngineers.map((e) => [String(e.name || '').trim().toLowerCase(), e]));

  const resolveEngineer = (rawVal) => {
    if (rawVal === null || rawVal === undefined || rawVal === '') return null;
    const asNum = Number(rawVal);
    if (Number.isInteger(asNum) && byId.has(asNum)) return byId.get(asNum);
    const clean = String(rawVal).trim().toLowerCase().replace(/^@/, '');
    return byUsername.get(clean) || byName.get(clean) || null;
  };

  const assignmentMap = new Map();
  for (const item of Array.isArray(rawAssignments) ? rawAssignments : []) {
    if (!item || !item.shiftDate || !item.startTime) continue;
    const key = `${String(item.shiftDate).trim()}|${String(item.startTime).trim()}`;
    const eng = resolveEngineer(item.userId !== undefined ? item.userId : (item.username || item.userName));
    assignmentMap.set(key, eng ? eng.id : null);
  }

  const warnings = Array.isArray(aiWarnings) ? aiWarnings.map(String).filter(Boolean) : [];
  const counts = new Map(
    dutyEngineers.map((e) => [e.id, { userId: e.id, name: e.name, username: e.username, currentWeekCount: 0, nextWeekCount: 0, totalCount: 0 }])
  );

  const flatAssignments = [];
  let prevUserId = null;
  let unassignedCount = 0;

  for (const slot of slots) {
    const key = `${slot.shiftDate}|${slot.startTime}`;
    const uid = assignmentMap.has(key) ? assignmentMap.get(key) : null;
    const eng = uid ? byId.get(uid) : null;

    if (!eng) {
      unassignedCount += 1;
      prevUserId = null;
    } else {
      if (prevUserId === eng.id && dutyEngineers.length > 1) {
        warnings.push(`Back-to-back consecutive shift for ${eng.name} on ${slot.shiftDate} (${slot.label}).`);
      }
      prevUserId = eng.id;
      const stats = counts.get(eng.id);
      if (stats) {
        if (slot.week === 'current') stats.currentWeekCount += 1;
        else stats.nextWeekCount += 1;
        stats.totalCount += 1;
      }
    }

    flatAssignments.push({
      week: slot.week,
      shiftDate: slot.shiftDate,
      dayOfWeek: slot.dayOfWeek,
      dayName: slot.dayName,
      startTime: slot.startTime,
      endTime: slot.endTime,
      userId: eng ? eng.id : null,
      userName: eng ? eng.name : null,
      username: eng ? eng.username : null,
    });
  }

  if (unassignedCount > 0) {
    warnings.push(`${unassignedCount} slot(s) were left unassigned.`);
  }

  const buildWeekObj = (weekKey, weekStart) => {
    const weekEnd = addDaysToIsoDate(weekStart, 7);
    const weekDays = days
      .filter((d) => d.week === weekKey)
      .map((d) => ({
        ...d,
        slots: flatAssignments.filter((a) => a.shiftDate === d.shiftDate),
      }));
    return { weekStart, weekEnd, days: weekDays };
  };

  return {
    status: 'ready',
    currentWeekStart,
    nextWeekStart,
    currentWeek: buildWeekObj('current', currentWeekStart),
    nextWeek: buildWeekObj('next', nextWeekStart),
    assignments: flatAssignments,
    fairness: [...counts.values()],
    warnings: [...new Set(warnings)],
    summary: String(summary || 'Generated 2-week roster across Current Week and Next Week.').trim(),
  };
}

function normalizeDayIndex(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number' && val >= 0 && val <= 6) return val;
  const s = String(val).trim().toLowerCase();
  if (!s) return null;
  if (/^[0-6]$/.test(s)) return Number(s);
  const idx = DAY_NAMES.findIndex((d) => d.toLowerCase().startsWith(s.slice(0, 3)));
  return idx >= 0 ? idx : null;
}

function normalizeStartTimesList(vals) {
  const valid = new Set(ROSTER_SLOTS.map((s) => s.startTime));
  const out = new Set();
  for (const raw of Array.isArray(vals) ? vals : []) {
    const s = String(raw || '').trim().toLowerCase();
    if (!s) continue;
    if (valid.has(s)) { out.add(s); continue; }
    if (s.includes('12:00') || s.includes('noon') || s.includes('morning') || s.includes('day') || s === '12') out.add('12:00');
    else if (s.includes('20:00') || s.includes('evening') || s.includes('8 pm') || s === '8pm' || s === '20') out.add('20:00');
    else if (s.includes('04:00') || s.includes('4:00') || s.includes('night') || s.includes('4 am') || s === '4am' || s === '4') out.add('04:00');
  }
  return [...out];
}

function solveTwoWeekRoster({
  rules = {},
  dutyEngineers = [],
  currentWeekStart,
  nextWeekStart,
  days,
  slots,
  summary = '',
  aiWarnings = [],
}) {
  const byId = new Map(dutyEngineers.map((e) => [Number(e.id), e]));
  const resolveEng = (item) => {
    const candidate = item?.userId ?? item?.id ?? item?.username ?? item?.userName ?? item?.name;
    if (candidate !== null && candidate !== undefined && candidate !== '') {
      const n = Number(candidate);
      if (Number.isInteger(n) && byId.has(n)) return byId.get(n);
      const clean = String(candidate).trim().toLowerCase().replace(/^@/, '');
      const exact = dutyEngineers.find((e) => e.username.toLowerCase() === clean || e.name.trim().toLowerCase() === clean);
      if (exact) return exact;
      const partial = dutyEngineers.filter((e) => e.username.toLowerCase().includes(clean) || e.name.toLowerCase().includes(clean));
      if (partial.length === 1) return partial[0];
    }
    return null;
  };

  // Track blocked keys (`${userId}|${shiftDate}|${startTime}`)
  const blocked = new Set();
  for (const u of Array.isArray(rules?.unavailable) ? rules.unavailable : []) {
    const eng = resolveEng(u);
    if (!eng) continue;
    const targetDates = new Set((Array.isArray(u.dates) ? u.dates : []).map((d) => String(d).trim()));
    const targetDays = new Set((Array.isArray(u.daysOfWeek) ? u.daysOfWeek : []).map(normalizeDayIndex).filter((x) => x !== null));
    const parsedTimes = normalizeStartTimesList(u.startTimes);
    const targetTimes = parsedTimes.length > 0 ? new Set(parsedTimes) : new Set(ROSTER_SLOTS.map((s) => s.startTime));

    for (const slot of slots) {
      const matchesDate = targetDates.size === 0 && targetDays.size === 0
        ? false
        : (targetDates.has(slot.shiftDate) || targetDays.has(slot.dayOfWeek));
      if (matchesDate && targetTimes.has(slot.startTime)) {
        blocked.add(`${eng.id}|${slot.shiftDate}|${slot.startTime}`);
      }
    }
  }

  const allowedTimesByUser = new Map();
  for (const a of Array.isArray(rules?.allowedStartTimes) ? rules.allowedStartTimes : []) {
    const eng = resolveEng(a);
    const parsed = eng ? normalizeStartTimesList(a.startTimes) : [];
    if (eng && parsed.length > 0) allowedTimesByUser.set(eng.id, new Set(parsed));
  }

  const maxWeekByUser = new Map();
  for (const m of Array.isArray(rules?.maxShiftsPerWeek) ? rules.maxShiftsPerWeek : []) {
    const eng = resolveEng(m);
    const lim = parseInt(m?.maxShifts, 10);
    if (eng && Number.isInteger(lim) && lim >= 0) maxWeekByUser.set(eng.id, lim);
  }

  const fixedMap = new Map();
  for (const f of Array.isArray(rules?.fixedAssignments) ? rules.fixedAssignments : []) {
    const eng = resolveEng(f);
    if (!eng || !f?.shiftDate || !f?.startTime) continue;
    const times = normalizeStartTimesList([f.startTime]);
    if (times.length === 1) {
      fixedMap.set(`${String(f.shiftDate).trim()}|${times[0]}`, eng);
    }
  }

  const totalByUser = new Map(dutyEngineers.map((e) => [e.id, 0]));
  const weekCountByUser = {
    current: new Map(dutyEngineers.map((e) => [e.id, 0])),
    next: new Map(dutyEngineers.map((e) => [e.id, 0])),
  };
  const slotTypeByUser = new Map(
    dutyEngineers.map((e) => [e.id, { '12:00': 0, '20:00': 0, '04:00': 0 }])
  );

  const solved = [];
  const solverWarnings = Array.isArray(aiWarnings) ? [...aiWarnings] : [];
  let prevUserId = null;
  let skippedForConsecutive = 0;

  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    const key = `${slot.shiftDate}|${slot.startTime}`;
    let chosen = null;

    const fixed = fixedMap.get(key);
    if (fixed && !blocked.has(`${fixed.id}|${key}`) && fixed.id !== prevUserId) {
      chosen = fixed;
    }

    if (!chosen) {
      const nonConsecutiveEligible = [];
      for (const eng of dutyEngineers) {
        if (eng.id === prevUserId) continue;
        if (blocked.has(`${eng.id}|${key}`)) continue;
        const allowedSet = allowedTimesByUser.get(eng.id);
        if (allowedSet && !allowedSet.has(slot.startTime)) continue;
        const maxWk = maxWeekByUser.get(eng.id);
        if (maxWk !== undefined && weekCountByUser[slot.week].get(eng.id) >= maxWk) continue;
        nonConsecutiveEligible.push(eng);
      }

      if (nonConsecutiveEligible.length > 0) {
        nonConsecutiveEligible.sort((a, b) => {
          const dTotal = totalByUser.get(a.id) - totalByUser.get(b.id);
          if (dTotal !== 0) return dTotal;
          const dWeek = weekCountByUser[slot.week].get(a.id) - weekCountByUser[slot.week].get(b.id);
          if (dWeek !== 0) return dWeek;
          const dType = slotTypeByUser.get(a.id)[slot.startTime] - slotTypeByUser.get(b.id)[slot.startTime];
          if (dType !== 0) return dType;
          const idxA = (dutyEngineers.indexOf(a) + i) % dutyEngineers.length;
          const idxB = (dutyEngineers.indexOf(b) + i) % dutyEngineers.length;
          return idxA - idxB;
        });
        chosen = nonConsecutiveEligible[0];
      } else {
        // Check if someone WOULD be eligible if not for consecutive rest protection
        const anyWithoutRestCheck = dutyEngineers.some((eng) => {
          if (blocked.has(`${eng.id}|${key}`)) return false;
          const allowedSet = allowedTimesByUser.get(eng.id);
          if (allowedSet && !allowedSet.has(slot.startTime)) return false;
          return true;
        });
        if (anyWithoutRestCheck) skippedForConsecutive += 1;
      }
    }

    if (chosen) {
      totalByUser.set(chosen.id, totalByUser.get(chosen.id) + 1);
      weekCountByUser[slot.week].set(chosen.id, weekCountByUser[slot.week].get(chosen.id) + 1);
      slotTypeByUser.get(chosen.id)[slot.startTime] += 1;
      prevUserId = chosen.id;
    } else {
      prevUserId = null;
    }

    solved.push({
      shiftDate: slot.shiftDate,
      startTime: slot.startTime,
      userId: chosen ? chosen.id : null,
    });
  }

  if (dutyEngineers.length === 1 && skippedForConsecutive > 0) {
    solverWarnings.push(
      `Only 1 active Duty Engineer is in the pool; left ${skippedForConsecutive} adjacent slot(s) unassigned to avoid consecutive 8-hour shifts.`
    );
  } else if (skippedForConsecutive > 0) {
    solverWarnings.push(
      `Left ${skippedForConsecutive} slot(s) unassigned where no engineer was available without a back-to-back consecutive shift.`
    );
  }

  return validateAndBuildPreview({
    rawAssignments: solved,
    dutyEngineers,
    currentWeekStart,
    nextWeekStart,
    days,
    slots,
    summary: summary || 'Balanced 2-week roster generated with consecutive-shift protection.',
    aiWarnings: solverWarnings,
  });
}

function buildClarificationResponse(dutyEngineers, customMessage = null) {
  const listLines = dutyEngineers.map((e, i) => `${i + 1}. ${e.name} (@${e.username})`).join('\n');
  const message = customMessage || (
    `Before generating the 2-week roster (Current Week + Next Week), please specify if any of the following Duty Engineers are unavailable on specific days or shifts:\n${listLines}`
  );
  return {
    status: 'needs_clarification',
    message,
    engineers: dutyEngineers.map((e) => ({ id: e.id, name: e.name, username: e.username })),
  };
}

async function generateAiRoster({
  prompt = '',
  answers = '',
  skipClarification = false,
  dutyEngineers = [],
  baseDate = null,
  settings = {},
} = {}) {
  const activeEngineers = (dutyEngineers || []).filter((u) => u && u.active && u.role === 'DUTY_ENGINEER');
  if (activeEngineers.length === 0) {
    throw new Error('No active Duty Engineers found. Create at least one Duty Engineer before using AI Roster.');
  }

  const cleanPrompt = String(prompt || '').trim();
  const cleanAnswers = String(answers || '').trim();

  if (!cleanPrompt && !cleanAnswers && !skipClarification) {
    return buildClarificationResponse(activeEngineers);
  }

  const { currentWeekStart, nextWeekStart, days, slots } = buildTwoWeekSlots(baseDate);
  const currentWeekEnd = addDaysToIsoDate(currentWeekStart, 6);
  const nextWeekEnd = addDaysToIsoDate(nextWeekStart, 6);

  const engineerListText = activeEngineers
    .map((e) => `- userId: ${e.id}, name: "${e.name}", username: "${e.username}"`)
    .join('\n');

  const dayListText = days
    .map((d) => `${d.shiftDate} (${d.dayName}, ${d.week} week)`)
    .join('\n');

  const hasClarified = skipClarification || cleanAnswers.length > 0;

  const systemPrompt = [
    'You are an assistant that extracts structured shift constraints for Watch Desk (2 weeks = 14 days, 3 daily 8h shifts: "12:00", "20:00", "04:00").',
    'Our backend scheduler handles slot assignment, fairness, and no-overlap rules automatically — you ONLY return compact JSON rules.',
    '',
    'CLARIFICATION RULE:',
    hasClarified
      ? 'The Admin has already provided clarification or requested immediate generation. Do NOT return needs_clarification; ALWAYS return status="ready".'
      : 'Only return status="needs_clarification" if the Admin prompt gives ZERO availability/unavailability/shift constraints (for example only saying "Make a fair roster"). If the Admin already named ANY day, date, engineer unavailability, or shift preference (e.g. "k2 not available on wed"), interpret it practically (e.g. "wed" = ALL Wednesdays in both weeks, all 3 shifts) and return status="ready" immediately without asking follow-up questions.',
    '',
    'OUTPUT STRICT JSON matching Schema A or Schema B (no markdown, keep it concise):',
    'Schema A: {"status":"needs_clarification","message":"List the Duty Engineers and ask who is unavailable and when"}',
    'Schema B: {"status":"ready","summary":"1 concise sentence","warnings":[],"rules":{"unavailable":[{"userId":number,"dates":["YYYY-MM-DD"],"daysOfWeek":["Wednesday"],"startTimes":["12:00","20:00","04:00"]}],"allowedStartTimes":[{"userId":number,"startTimes":["12:00"]}],"fixedAssignments":[{"shiftDate":"YYYY-MM-DD","startTime":"12:00","userId":number}],"maxShiftsPerWeek":[{"userId":number,"maxShifts":number}]}}',
  ].join('\n');

  const userPromptParts = [
    `Active Duty Engineers (${activeEngineers.length}):`,
    engineerListText,
    '',
    `Current Week: ${currentWeekStart} to ${currentWeekEnd}`,
    `Next Week: ${nextWeekStart} to ${nextWeekEnd}`,
    'Dates:',
    dayListText,
    '',
    `Admin Prompt: ${cleanPrompt || '(No prompt details provided)'}`,
  ];
  if (cleanAnswers) {
    userPromptParts.push(`Admin Availability Clarification Answer: ${cleanAnswers}`);
  }
  if (skipClarification) {
    userPromptParts.push('Note: Admin confirmed everyone is available unless noted above. Return status="ready" now.');
  }

  const aiResp = await callAiJsonCompletion({
    model: settings.aiModel,
    apiKey: settings.aiApiKey,
    maxTokens: 900,
    systemPrompt,
    userPrompt: userPromptParts.join('\n'),
  });

  if (aiResp?.status === 'needs_clarification' && !hasClarified) {
    return buildClarificationResponse(activeEngineers, aiResp.message);
  }

  // Support either explicit 42-slot assignments (if provided) OR compact rules solved deterministically
  const rawAssignments = Array.isArray(aiResp?.assignments) ? aiResp.assignments : [];
  if (rawAssignments.length > 0) {
    return validateAndBuildPreview({
      rawAssignments,
      dutyEngineers: activeEngineers,
      currentWeekStart,
      nextWeekStart,
      days,
      slots,
      summary: aiResp.summary,
      aiWarnings: aiResp.warnings,
    });
  }

  return solveTwoWeekRoster({
    rules: aiResp?.rules || {},
    dutyEngineers: activeEngineers,
    currentWeekStart,
    nextWeekStart,
    days,
    slots,
    summary: aiResp?.summary,
    aiWarnings: aiResp?.warnings,
  });
}

module.exports = {
  OPENROUTER_ENDPOINT,
  OPENROUTER_DEFAULT_MODEL,
  buildTwoWeekSlots,
  validateAndBuildPreview,
  generateAiRoster,
  testAiConnection,
  setAiHttpPost,
};
