import type { ToolDefinition } from "../mcp/types";
import type { LarkApi } from "../lark/types";
import { clampInt, compact, ok, seg, toIso, toUnixSeconds, ToolInputError } from "./_shared";

type AnyArgs = Record<string, unknown>;

function text(args: AnyArgs, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s ? s : undefined;
}

function calendarId(args: AnyArgs): string {
  return text(args, "calendar_id") ?? "primary";
}

async function resolveCalendarId(args: AnyArgs, lark: LarkApi): Promise<string> {
  const explicit = text(args, "calendar_id");
  if (explicit && explicit !== "primary") return explicit;
  const res = await lark.request<{ calendar?: Record<string, unknown>; calendar_id?: string }>({
    method: "POST",
    path: "/open-apis/calendar/v4/calendars/primary",
  });
  return String(res.data.calendar?.calendar_id ?? res.data.calendar_id ?? "primary");
}

function unixTime(value: unknown, field: string, defaultOffset = "Z"): number {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new ToolInputError(`${field}: expected ISO 8601 date/time or unix seconds`);
  }
  return toUnixSeconds(value, field, defaultOffset);
}

function zonedUnix(value: string, timezone?: string): number {
  if (/^\d+$/.test(value.trim()) || /^[0-9]{4}-/.test(value.trim()) && /[Zz]|[+-]\d{2}:?\d{2}$/.test(value.trim())) {
    return toUnixSeconds(value, "time");
  }
  if (!timezone) return toUnixSeconds(value, "time");
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?)?$/.test(value.trim())) {
    return toUnixSeconds(value, "time");
  }
  try {
    const [date, clock = "00:00"] = value.trim().replace(" ", "T").split("T");
    const [y, m, d] = date!.split("-").map(Number);
    const [hh, mm, ss = 0] = clock!.split(":").map(Number);
    let guess = Date.UTC(y!, m! - 1, d!, hh!, mm!, ss!);
    for (let i = 0; i < 3; i++) {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
      }).formatToParts(new Date(guess));
      const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
      const rendered = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
      const adjustment = guess - rendered;
      guess += adjustment;
    }
    return Math.floor(guess / 1000);
  } catch {
    throw new ToolInputError(`timezone: invalid IANA timezone ${timezone}`);
  }
}

function timeInfo(value: string, timezone: string | undefined, allDay: boolean): Record<string, unknown> {
  if (allDay) {
    const date = value.trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ToolInputError("all-day start/end: expected YYYY-MM-DD");
    return compact({ date, timezone });
  }
  const unix = zonedUnix(value, timezone);
  return compact({ timestamp: String(unix), timezone });
}

function eventTime(value: unknown): { iso?: string; allDay?: boolean } {
  if (!value || typeof value !== "object") return {};
  const v = value as Record<string, unknown>;
  const date = typeof v.date === "string" ? v.date : undefined;
  const timestamp = typeof v.timestamp === "string" ? v.timestamp : typeof v.timestamp === "number" ? String(v.timestamp) : undefined;
  if (date) return { iso: `${date}T00:00:00Z`, allDay: true };
  if (timestamp) return { iso: toIso(timestamp) };
  if (typeof v.date_time === "string") return { iso: v.date_time };
  return {};
}

function attendeeCount(event: Record<string, unknown>): number {
  const attendees = event.attendees;
  return Array.isArray(attendees) ? attendees.length : 0;
}

function meetingLink(event: Record<string, unknown>): unknown {
  const vchat = event.vchat as Record<string, unknown> | undefined;
  if (!vchat) return undefined;
  return vchat.meeting_url ?? vchat.url ?? vchat.meeting_link;
}

function locationText(location: unknown): unknown {
  if (typeof location === "string") return location;
  if (location && typeof location === "object") {
    const v = location as Record<string, unknown>;
    return v.name ?? v.address;
  }
  return undefined;
}

function organizer(event: Record<string, unknown>): unknown {
  const organizer = event.organizer;
  if (organizer && typeof organizer === "object") {
    const o = organizer as Record<string, unknown>;
    return { name: o.display_name ?? o.name, open_id: o.open_id, email: o.email };
  }
  return organizer;
}

function isoFromApi(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value);
  if (/^\d+$/.test(text)) return toIso(text);
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

const calendarSchemas = {
  calendar_id: { type: "string" as const, description: "Calendar ID. Omit to use the user's primary calendar; use \"primary\" explicitly only if needed." },
  start_time: { type: ["string", "number"] as unknown as ("string" | "number")[], description: "Range start as ISO 8601 or unix seconds. Defaults to now." },
  end_time: { type: ["string", "number"] as unknown as ("string" | "number")[], description: "Range end as ISO 8601 or unix seconds. Defaults to start +7 days; max span 40 days." },
  summary: { type: "string" as const, description: "Event title." },
  start: { type: "string" as const, description: "Start date/time. ISO 8601 with offset, or YYYY-MM-DD for all-day." },
  end: { type: "string" as const, description: "End date/time. ISO 8601 with offset, or YYYY-MM-DD for all-day." },
  timezone: { type: "string" as const, description: "IANA timezone name, e.g. Asia/Shanghai, used when start/end do not contain an offset." },
  all_day: { type: "boolean" as const, description: "Whether this is an all-day event.", default: false },
  description: { type: "string" as const, description: "Event description or agenda text." },
  location: { type: "string" as const, description: "Event location name." },
  open_ids: { type: "array" as const, items: { type: "string" as const, description: "Attendee open_id (ou_...)." }, description: "Open IDs of user attendees." },
  emails: { type: "array" as const, items: { type: "string" as const, description: "Attendee email." }, description: "Email addresses of user attendees." },
  chat_ids: { type: "array" as const, items: { type: "string" as const, description: "Chat ID (oc_...)." }, description: "Chat IDs to invite as chat attendees." },
  need_notification: { type: "boolean" as const, description: "Whether Lark sends invitations or delete notifications.", default: true },
  with_meeting: { type: "boolean" as const, description: "Create an automatic Lark/VC meeting link.", default: false },
  reminders: { type: "array" as const, items: { type: "integer" as const, description: "Reminder lead time in minutes." }, description: "Reminder minutes before the event." },
  event_id: { type: "string" as const, description: "Lark calendar event_id (normally ends in _0 or an instance occurrence suffix)." },
  notify: { type: "boolean" as const, description: "Send a notification to attendees.", default: true },
  add_open_ids: { type: "array" as const, items: { type: "string" as const, description: "Open ID (ou_...)." }, description: "Open IDs to add." },
  add_emails: { type: "array" as const, items: { type: "string" as const, description: "Email address." }, description: "Emails to add." },
  add_chat_ids: { type: "array" as const, items: { type: "string" as const, description: "Chat ID (oc_...)." }, description: "Chat IDs to add." },
  remove_attendee_ids: { type: "array" as const, items: { type: "string" as const, description: "Attendee open_id, email, or chat_id." }, description: "Attendee IDs to remove." },
};

export const calendarTools: ToolDefinition[] = [
  {
    name: "lark_calendar_list_events",
    title: "List calendar events",
    description: "Lists recurring-expanded calendar events in a time range (max 40 days). Defaults to the primary calendar and now through 7 days. Returns event IDs and compact event details.",
    inputSchema: { type: "object", properties: { start_time: calendarSchemas.start_time, end_time: calendarSchemas.end_time, calendar_id: calendarSchemas.calendar_id }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args: AnyArgs, ctx) {
      const now = Math.floor(Date.now() / 1000);
      const start = args.start_time === undefined ? now : unixTime(args.start_time, "start_time");
      const end = args.end_time === undefined ? start + 7 * 86400 : unixTime(args.end_time, "end_time");
      if (end <= start) throw new ToolInputError("end_time: must be after start_time");
      if (end - start > 40 * 86400) throw new ToolInputError("Time range exceeds 40 days; narrow start_time/end_time");
      const id = await resolveCalendarId(args, ctx.lark);
      const res = await ctx.lark.request<{ items?: Record<string, unknown>[] }>({
        method: "GET",
        path: `/open-apis/calendar/v4/calendars/${seg(id)}/events/instance_view`,
        query: { start_time: String(start), end_time: String(end) },
      });
      const items = Array.from(new Map((res.data.items ?? []).map((event) => {
        const key = `${event.event_id ?? ""}|${String((event.start_time as Record<string, unknown> | undefined)?.timestamp ?? "")}|${String((event.end_time as Record<string, unknown> | undefined)?.timestamp ?? "")}`;
        return [key, event] as const;
      })).values());
      items.sort((a, b) => Number((a.start_time as Record<string, unknown> | undefined)?.timestamp ?? 0) - Number((b.start_time as Record<string, unknown> | undefined)?.timestamp ?? 0));
      return ok(compact({
        calendar_id: id,
        events: items.map((event) => {
          const s = eventTime(event.start_time);
          const e = eventTime(event.end_time);
          return compact({
            event_id: event.event_id,
            summary: event.summary,
            start: s.iso,
            end: e.iso,
            all_day: Boolean(event.is_all_day) || Boolean(s.allDay) || Boolean(e.allDay),
            location: locationText(event.location),
            organizer: organizer(event),
            attendee_count: attendeeCount(event),
            meeting_link: meetingLink(event),
            status: event.status,
            app_link: event.app_link,
          });
        }),
      }));
    },
  },
  {
    name: "lark_calendar_create_event",
    title: "Create calendar event",
    description: "Creates an event on the primary or specified calendar, optionally inviting open IDs, emails and chats and creating a VC link. Adding invitees may notify people.",
    inputSchema: {
      type: "object",
      properties: {
        summary: { ...calendarSchemas.summary, description: "Event title (required)." },
        start: { ...calendarSchemas.start, description: "Start ISO 8601 with offset, or YYYY-MM-DD for all-day (required)." },
        end: { ...calendarSchemas.end, description: "End ISO 8601 with offset, or YYYY-MM-DD for all-day (required)." },
        timezone: calendarSchemas.timezone,
        all_day: calendarSchemas.all_day,
        calendar_id: calendarSchemas.calendar_id,
        description: calendarSchemas.description,
        location: calendarSchemas.location,
        open_ids: calendarSchemas.open_ids,
        emails: calendarSchemas.emails,
        chat_ids: calendarSchemas.chat_ids,
        need_notification: calendarSchemas.need_notification,
        with_meeting: calendarSchemas.with_meeting,
        reminders: calendarSchemas.reminders,
      },
      required: ["summary", "start", "end"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    write: true,
    async handler(args: AnyArgs, ctx) {
      const summary = text(args, "summary");
      const start = text(args, "start");
      const end = text(args, "end");
      if (!summary) throw new ToolInputError("summary: required");
      if (!start) throw new ToolInputError("start: required");
      if (!end) throw new ToolInputError("end: required");
      const timezone = text(args, "timezone");
      const allDay = args.all_day === true;
      const body: Record<string, unknown> = {
        summary,
        start_time: timeInfo(start, timezone, allDay),
        end_time: timeInfo(end, timezone, allDay),
      };
      body.need_notification = args.need_notification !== false;
      const description = text(args, "description");
      if (description) body.description = description;
      const location = text(args, "location");
      if (location) body.location = { name: location };
      if (args.with_meeting === true) body.vchat = { vc_type: "vc" };
      if (Array.isArray(args.reminders)) {
        body.reminders = args.reminders.map((minutes) => ({ minutes: clampInt(minutes, 0, 10080, 0) }));
      }
      const id = await resolveCalendarId(args, ctx.lark);
      const created = await ctx.lark.request<{ event?: Record<string, unknown> }>({
        method: "POST",
        path: `/open-apis/calendar/v4/calendars/${seg(id)}/events`,
        body,
      });
      const event = created.data.event ?? {};
      const eventId = String(event.event_id ?? "");
      if (!eventId) throw new ToolInputError("Calendar API returned no event_id");
      const attendees: Record<string, unknown>[] = [];
      for (const openId of (args.open_ids as string[] | undefined) ?? []) attendees.push({ type: "user", user_id: openId });
      for (const email of (args.emails as string[] | undefined) ?? []) attendees.push({ type: "third_party", third_party_email: email });
      for (const chatId of (args.chat_ids as string[] | undefined) ?? []) attendees.push({ type: "chat", chat_id: chatId });
      if (attendees.length) {
        await ctx.lark.request({
          method: "POST",
          path: `/open-apis/calendar/v4/calendars/${seg(id)}/events/${seg(eventId)}/attendees`,
          query: { user_id_type: "open_id" },
          body: { attendees, need_notification: args.need_notification !== false },
        });
      }
      return ok(compact({ event_id: eventId, calendar_id: id, app_link: event.app_link }));
    },
  },
  {
    name: "lark_calendar_update_event",
    title: "Update calendar event",
    description: "Patches event summary, time, description or location and can add/remove attendees. Add calls notify according to notify.",
    inputSchema: {
      type: "object",
      properties: {
        event_id: calendarSchemas.event_id,
        calendar_id: calendarSchemas.calendar_id,
        summary: calendarSchemas.summary,
        start: calendarSchemas.start,
        end: calendarSchemas.end,
        timezone: calendarSchemas.timezone,
        all_day: calendarSchemas.all_day,
        description: calendarSchemas.description,
        location: calendarSchemas.location,
        add_open_ids: calendarSchemas.add_open_ids,
        add_emails: calendarSchemas.add_emails,
        add_chat_ids: calendarSchemas.add_chat_ids,
        remove_attendee_ids: calendarSchemas.remove_attendee_ids,
        notify: calendarSchemas.notify,
      },
      required: ["event_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    write: true,
    async handler(args: AnyArgs, ctx) {
      const eventId = text(args, "event_id");
      if (!eventId) throw new ToolInputError("event_id: required");
      const id = await resolveCalendarId(args, ctx.lark);
      const timezone = text(args, "timezone");
      const allDay = args.all_day === true;
      const body: Record<string, unknown> = {};
      if (args.summary !== undefined) body.summary = text(args, "summary");
      if (args.start !== undefined) body.start_time = timeInfo(String(args.start), timezone, allDay);
      if (args.end !== undefined) body.end_time = timeInfo(String(args.end), timezone, allDay);
      if (args.description !== undefined) body.description = text(args, "description");
      if (args.location !== undefined) body.location = { name: text(args, "location") };
      let event: Record<string, unknown> | undefined;
      if (Object.keys(body).length) {
        body.need_notification = args.notify !== false;
        const res = await ctx.lark.request<{ event?: Record<string, unknown> }>({
          method: "PATCH",
          path: `/open-apis/calendar/v4/calendars/${seg(id)}/events/${seg(eventId)}`,
          query: { user_id_type: "open_id" },
          body,
        });
        event = res.data.event;
      }
      const notify = args.notify !== false;
      const removeIds = (args.remove_attendee_ids as string[] | undefined) ?? [];
      if (removeIds.length) {
        const deleteIds = removeIds.map((attendeeId) => {
          if (attendeeId.includes("@")) return { type: "third_party", third_party_email: attendeeId };
          if (attendeeId.startsWith("oc_")) return { type: "chat", chat_id: attendeeId };
          return { type: "user", user_id: attendeeId };
        });
        await ctx.lark.request({
          method: "POST",
          path: `/open-apis/calendar/v4/calendars/${seg(id)}/events/${seg(eventId)}/attendees/batch_delete`,
          query: { user_id_type: "open_id" },
          body: { delete_ids: deleteIds, need_notification: notify },
        });
      }
      const attendees: Record<string, unknown>[] = [];
      for (const openId of (args.add_open_ids as string[] | undefined) ?? []) attendees.push({ type: "user", user_id: openId });
      for (const email of (args.add_emails as string[] | undefined) ?? []) attendees.push({ type: "third_party", third_party_email: email });
      for (const chatId of (args.add_chat_ids as string[] | undefined) ?? []) attendees.push({ type: "chat", chat_id: chatId });
      if (attendees.length) {
        await ctx.lark.request({
          method: "POST",
          path: `/open-apis/calendar/v4/calendars/${seg(id)}/events/${seg(eventId)}/attendees`,
          query: { user_id_type: "open_id" },
          body: { attendees, need_notification: notify },
        });
      }
      return ok(compact({ event_id: eventId, calendar_id: id, app_link: event?.app_link }));
    },
  },
  {
    name: "lark_calendar_delete_event",
    title: "Delete calendar event",
    description: "Deletes a calendar event and optionally notifies attendees. This is destructive.",
    inputSchema: { type: "object", properties: { event_id: calendarSchemas.event_id, calendar_id: calendarSchemas.calendar_id, notify: calendarSchemas.notify }, required: ["event_id"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    write: true,
    async handler(args: AnyArgs, ctx) {
      const eventId = text(args, "event_id");
      if (!eventId) throw new ToolInputError("event_id: required");
      const id = await resolveCalendarId(args, ctx.lark);
      await ctx.lark.request({
        method: "DELETE",
        path: `/open-apis/calendar/v4/calendars/${seg(id)}/events/${seg(eventId)}`,
        query: { need_notification: args.notify !== false },
      });
      return ok(compact({ event_id: eventId, calendar_id: id, deleted: true }));
    },
  },
  {
    name: "lark_calendar_freebusy",
    title: "Query calendar free/busy",
    description: "Returns merged busy intervals for one or more open_ids in a time range. Defaults to the connected user.",
    inputSchema: {
      type: "object",
      properties: {
        start_time: calendarSchemas.start_time,
        end_time: calendarSchemas.end_time,
        open_ids: { type: "array", items: { type: "string", description: "User open_id (ou_...)." }, description: "Open IDs to query; omit for the connected user." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    write: false,
    async handler(args: AnyArgs, ctx) {
      const now = Math.floor(Date.now() / 1000);
      const start = args.start_time === undefined ? now : unixTime(args.start_time, "start_time");
      const end = args.end_time === undefined ? start + 7 * 86400 : unixTime(args.end_time, "end_time");
      if (end <= start) throw new ToolInputError("end_time: must be after start_time");
      let openIds = (args.open_ids as string[] | undefined) ?? [];
      if (!openIds.length) openIds = [(await ctx.lark.me()).openId];
      const res = await ctx.lark.request<{ freebusy_lists?: Record<string, unknown>[] }>({
        method: "POST",
        path: "/open-apis/calendar/v4/freebusy/batch",
        body: {
          time_min: new Date(start * 1000).toISOString(),
          time_max: new Date(end * 1000).toISOString(),
          user_ids: openIds,
          need_rsvp_status: true,
        },
      });
      const users: Record<string, unknown>[] = openIds.map((openId) => {
        const row = (res.data.freebusy_lists ?? []).find((item) => item.user_id === openId);
        const raw = (row?.freebusy_items as Record<string, unknown>[] | undefined) ?? [];
        const intervals = raw.map((item) => {
          const s = typeof item.start_time === "string" ? item.start_time : "";
          const e = typeof item.end_time === "string" ? item.end_time : "";
          return compact({ start: isoFromApi(s), end: isoFromApi(e) });
        });
        return compact({ open_id: openId, busy: intervals });
      });
      return ok(compact({ users }));
    },
  },
];
