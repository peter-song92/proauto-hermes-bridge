const http = require('http');
const fs = require('fs');

const port = Number(process.env.PORT || 8787);
const businessName = process.env.BUSINESS_NAME || 'Pro Auto Repair';
const tokenPath = process.env.GOOGLE_TOKEN_PATH || '/data/google-token.json';
const timeZone = process.env.TZ || 'America/New_York';

function send(res, code, body) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

function redirect(res, url) {
  res.statusCode = 302;
  res.setHeader('Location', url);
  res.end();
}

function readBody(req) {
  return new Promise(resolve => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
    });
    req.on('end', () => resolve(raw));
  });
}

function loadToken() {
  if (!fs.existsSync(tokenPath)) return null;
  return JSON.parse(fs.readFileSync(tokenPath, 'utf8'));
}

function saveToken(token) {
  fs.mkdirSync('/data', { recursive: true });
  fs.writeFileSync(tokenPath, JSON.stringify(token, null, 2));
}

async function refreshToken(token) {
  if (!token.refresh_token) throw new Error('google_refresh_token_missing');
  if (token.expires_at && token.expires_at > Date.now() + 60_000) return token;

  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    client_secret: process.env.GOOGLE_CLIENT_SECRET,
    refresh_token: token.refresh_token,
    grant_type: 'refresh_token'
  });

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params
  });

  const body = await response.text();
  if (!response.ok) throw new Error(`google_refresh_failed_${response.status}: ${body}`);

  const next = JSON.parse(body);
  const merged = {
    ...token,
    ...next,
    refresh_token: token.refresh_token,
    expires_at: Date.now() + ((next.expires_in || 3600) * 1000)
  };

  saveToken(merged);
  return merged;
}

async function googleToken() {
  const token = loadToken();
  if (!token) throw new Error('google_oauth_not_connected');
  return refreshToken(token);
}

function formatSlot(date) {
  return new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone
  }).format(date);
}

function overlaps(start, end, busy) {
  return busy.some(item => start < new Date(item.end) && end > new Date(item.start));
}

function nextCandidates(args) {
  const slots = [];
  const now = new Date();
  const wanted = JSON.stringify(args || {}).toLowerCase();
  const preferMorning = wanted.includes('morning');
  const preferAfternoon = wanted.includes('afternoon') || wanted.includes('pm');
  const durationMinutes = Number(args?.duration_minutes || 60);
  const intervalMinutes = 15;
  const openHour = 9;
  const closeHour = 17;

  for (let d = 1; d <= 10; d += 1) {
    const day = new Date(now);
    day.setDate(now.getDate() + d);
    const weekday = day.getDay();
    if (weekday === 0 || weekday === 6) continue;

    const dayOpen = new Date(day);
    dayOpen.setHours(openHour, 0, 0, 0);
    const dayClose = new Date(day);
    dayClose.setHours(closeHour, 0, 0, 0);

    for (let cursor = new Date(dayOpen); cursor < dayClose; cursor.setMinutes(cursor.getMinutes() + intervalMinutes)) {
      const start = new Date(day);
      start.setHours(cursor.getHours(), cursor.getMinutes(), 0, 0);
      const end = new Date(start);
      end.setMinutes(start.getMinutes() + durationMinutes);
      if (end > dayClose) continue;
      if (preferMorning && start.getHours() >= 12) continue;
      if (preferAfternoon && start.getHours() < 12) continue;
      slots.push({ start, end });
    }
  }

  return slots;
}

async function getFreeSlots(args) {
  const token = await googleToken();
  const candidates = nextCandidates(args);
  const timeMin = candidates[0].start.toISOString();
  const timeMax = candidates[candidates.length - 1].end.toISOString();

  const response = await fetch('https://www.googleapis.com/calendar/v3/freeBusy', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token.access_token}`
    },
    body: JSON.stringify({
      timeMin,
      timeMax,
      timeZone,
      items: [{ id: process.env.GOOGLE_CALENDAR_ID }]
    })
  });

  const body = await response.text();
  if (!response.ok) throw new Error(`google_freebusy_failed_${response.status}: ${body}`);

  const json = JSON.parse(body);
  const busy = json.calendars?.[process.env.GOOGLE_CALENDAR_ID]?.busy || [];
  return candidates.filter(slot => !overlaps(slot.start, slot.end, busy)).slice(0, 2);
}

async function createCalendarEvent(args) {
  const token = await googleToken();
  const slotStart = args.slot_start || args.start || args.selected_slot_start;
  if (!slotStart) throw new Error('slot_start_required');

  const start = new Date(slotStart);
  if (Number.isNaN(start.getTime())) throw new Error('slot_start_invalid');

  const end = new Date(start);
  end.setMinutes(start.getMinutes() + Number(args.duration_minutes || 60));

  const busySlots = await getBusyBetween(start, end);
  if (busySlots.length) {
    return {
      reserved: false,
      reason: 'slot_no_longer_available'
    };
  }

  const callerName = args.caller_name || args.name || 'Caller';
  const callerPhone = args.caller_phone || args.phone || 'unknown phone';
  const serviceReason = args.service_reason || args.reason || 'service request';
  const vehicle = args.vehicle || [args.vehicle_year, args.vehicle_make, args.vehicle_model].filter(Boolean).join(' ') || 'vehicle not provided';

  const event = {
    summary: `Pro Auto: ${serviceReason} - ${callerPhone}`,
    description: [
      `Caller: ${callerName}`,
      `Phone: ${callerPhone}`,
      `Vehicle: ${vehicle}`,
      `Reason: ${serviceReason}`,
      'Source: Vapi receptionist',
      'Status: reserved by AI receptionist; shop may contact caller if details need adjustment.'
    ].join('\n'),
    start: {
      dateTime: start.toISOString(),
      timeZone
    },
    end: {
      dateTime: end.toISOString(),
      timeZone
    }
  };

  const response = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(process.env.GOOGLE_CALENDAR_ID)}/events`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token.access_token}`
    },
    body: JSON.stringify(event)
  });

  const body = await response.text();
  if (!response.ok) throw new Error(`google_event_insert_failed_${response.status}: ${body}`);

  const created = JSON.parse(body);
  return {
    reserved: true,
    eventId: created.id,
    htmlLink: created.htmlLink,
    start,
    end,
    callerName,
    callerPhone,
    serviceReason
  };
}

async function getBusyBetween(start, end) {
  const token = await googleToken();
  const response = await fetch('https://www.googleapis.com/calendar/v3/freeBusy', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token.access_token}`
    },
    body: JSON.stringify({
      timeMin: start.toISOString(),
      timeMax: end.toISOString(),
      timeZone,
      items: [{ id: process.env.GOOGLE_CALENDAR_ID }]
    })
  });

  const body = await response.text();
  if (!response.ok) throw new Error(`google_freebusy_failed_${response.status}: ${body}`);

  const json = JSON.parse(body);
  return json.calendars?.[process.env.GOOGLE_CALENDAR_ID]?.busy || [];
}

async function askHermes(slots, args) {
  const slotText = slots.map(slot => formatSlot(slot.start)).join(', ');
  const response = await fetch(`${process.env.HERMES_AGENT_URL}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${process.env.HERMES_API_SERVER_KEY}`
    },
    body: JSON.stringify({
      model: 'hermes-agent',
      messages: [
        { role: 'system', content: 'You are Hermes for Pro Auto Repair scheduling. Never say confirmed. Use only supplied slots. Do not invent names, staff names, or caller names. Say "We have tentative availability" instead of naming any person.' },
        {
          role: 'user',
          content: [
            'Caller asks appointment availability.',
            `Business: ${businessName}`,
            `Tool args: ${JSON.stringify(args || {})}`,
            `Available slots: ${slotText}`,
            'Return one concise sentence. Start with "We have tentative availability". Say shop will confirm. Do not mention Tom or any person name.'
          ].join('\n')
        }
      ]
    })
  });

  const text = await response.text();
  if (!response.ok) throw new Error(`hermes_api_failed_${response.status}: ${text}`);

  const json = JSON.parse(text);
  return json.choices?.[0]?.message?.content || `Tentative openings: ${slotText}. Shop will confirm.`;
}

async function sendTelegram(text) {
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.PETER_CHAT_ID) throw new Error('telegram_env_missing');

  const response = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: process.env.PETER_CHAT_ID, text })
  });

  const body = await response.text();
  if (!response.ok) throw new Error(`telegram_error_${response.status}: ${body}`);
}

async function notifyReservation(reservation) {
  await sendTelegram([
    'Pro Auto appointment reserved',
    `Caller: ${reservation.callerName}`,
    `Phone: ${reservation.callerPhone}`,
    `Service: ${reservation.serviceReason}`,
    `Time: ${formatSlot(reservation.start)}`,
    `Event: ${reservation.htmlLink || reservation.eventId}`
  ].join('\n'));
}

function deepGet(obj, path) {
  return path.split('.').reduce((value, key) => value && value[key], obj);
}

function firstValue(obj, paths) {
  for (const path of paths) {
    const value = deepGet(obj, path);
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return '';
}

function buildNotification(body) {
  const message = body.message || body;
  const call = message.call || body.call || {};
  const artifact = message.artifact || body.artifact || call.artifact || {};
  const analysis = message.analysis || body.analysis || call.analysis || {};
  const structured = analysis.structuredData || message.structuredData || body.structuredData || {};
  const transcript = artifact.transcript || body.transcript || '';
  const summary = analysis.summary || structured.outcome || body.summary || '';
  const type = message.type || body.type || '';
  const phone = firstValue({ message, body, call }, ['message.customer.number', 'call.customer.number', 'call.from']) || 'unknown';
  const callId = call.id || message.callId || body.callId || 'unknown';
  const detail = structured.actionDetail || structured.callerIntent || summary || 'Caller needs follow-up.';
  const searchText = JSON.stringify({ structured, summary, transcript }).toLowerCase();
  const needsAction = Boolean(structured.actionRequired) ||
    ['callback', 'call back', 'appointment', 'schedule', 'confirm', 'confirmation', 'tentative'].some(word => searchText.includes(word));

  if (type && type !== 'end-of-call-report') return { shouldNotify: false, reason: `ignored_event_type_${type}` };
  if (!needsAction) return { shouldNotify: false, reason: 'no_callback_or_confirmation_needed' };

  return {
    shouldNotify: true,
    text: [
      'Pro Auto follow-up needed',
      `Caller: ${phone}`,
      `Reason: ${String(detail).slice(0, 500)}`,
      'Action: call/text back to confirm.',
      `Call ID: ${callId}`
    ].join('\n')
  };
}

async function handleOAuthStart(res) {
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: process.env.GOOGLE_REDIRECT_URI,
    response_type: 'code',
    scope: 'https://www.googleapis.com/auth/calendar',
    access_type: 'offline',
    prompt: 'consent'
  });

  redirect(res, `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
}

async function handleOAuthCallback(req, res) {
  const url = new URL(req.url, process.env.GOOGLE_REDIRECT_URI);
  const code = url.searchParams.get('code');
  if (!code) return send(res, 400, { error: 'missing_code' });

  const params = new URLSearchParams({
    code,
    client_id: process.env.GOOGLE_CLIENT_ID,
    client_secret: process.env.GOOGLE_CLIENT_SECRET,
    redirect_uri: process.env.GOOGLE_REDIRECT_URI,
    grant_type: 'authorization_code'
  });

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params
  });

  const body = await response.text();
  if (!response.ok) return send(res, 500, { error: 'google_token_failed', detail: body });

  const token = JSON.parse(body);
  token.expires_at = Date.now() + ((token.expires_in || 3600) * 1000);
  saveToken(token);
  return send(res, 200, { ok: true, googleConnected: true, calendarId: process.env.GOOGLE_CALENDAR_ID });
}

async function handleVapiTools(raw, res) {
  let body = {};
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch (_) {}

  const calls = body.toolCallList || body.message?.toolCallList || [];
  const firstCall = calls[0] || {};
  const toolCallId = firstCall.id || body.toolCallId || 'demo';
  const args = firstCall.function?.arguments || firstCall.arguments || body.arguments || body;
  const toolName = firstCall.function?.name || firstCall.name || body.toolName || body.name || '';

  if (toolName === 'reserve_calendar_slot' || args.action === 'reserve_calendar_slot') {
    const reservation = await createCalendarEvent(args);
    if (!reservation.reserved) {
      return send(res, 200, {
        results: [{
          toolCallId,
          result: 'That time is no longer available. Please choose another available time.'
        }],
        source: 'hermes-calendar-bridge',
        mode: 'google_calendar_reserve'
      });
    }

    await notifyReservation(reservation);
    return send(res, 200, {
      results: [{
        toolCallId,
        result: 'I reserved that time for you. The shop may contact you if any details need adjustment.'
      }],
      source: 'hermes-calendar-bridge',
      mode: 'google_calendar_reserve',
      eventId: reservation.eventId
    });
  }

  const slots = await getFreeSlots(args);
  const result = slots.length
    ? await askHermes(slots, args)
    : 'No clear opening found in that window. I can take callback request and shop will confirm availability.';

  return send(res, 200, { results: [{ toolCallId, result }], source: 'hermes-calendar-bridge', mode: 'google_calendar_freebusy' });
}

async function handleVapiEvents(raw, res) {
  let body = {};
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch (_) {}

  const notification = buildNotification(body);
  if (notification.shouldNotify) await sendTelegram(notification.text);

  return send(res, 200, {
    ok: true,
    source: 'hermes-calendar-bridge',
    eventEndpoint: '/vapi/events',
    notified: notification.shouldNotify,
    reason: notification.reason || 'telegram_sent'
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const raw = await readBody(req);
    console.log(JSON.stringify({ at: new Date().toISOString(), method: req.method, path: req.url, body: raw || null }));

    if (req.method === 'GET' && req.url === '/health') {
      return send(res, 200, {
        ok: true,
        service: 'hermes-calendar-bridge',
        path: req.url,
        googleConnected: Boolean(loadToken()),
        calendarId: process.env.GOOGLE_CALENDAR_ID,
        hermesAgentUrl: process.env.HERMES_AGENT_URL
      });
    }

    if (req.method === 'GET' && req.url === '/google/oauth/start') return handleOAuthStart(res);
    if (req.method === 'GET' && req.url.startsWith('/google/oauth/callback')) return handleOAuthCallback(req, res);
    if (req.method === 'POST' && req.url === '/vapi/tools') return handleVapiTools(raw, res);
    if (req.method === 'POST' && req.url === '/vapi/events') return handleVapiEvents(raw, res);

    return send(res, 404, { error: 'not_found', path: req.url });
  } catch (error) {
    console.error(JSON.stringify({ at: new Date().toISOString(), event: 'bridge_error', message: error.message }));
    return send(res, 500, { error: 'bridge_error', message: error.message });
  }
});

server.listen(port, '0.0.0.0', () => {
  console.log(JSON.stringify({ event: 'server_started', service: 'hermes-calendar-bridge', port }));
});
