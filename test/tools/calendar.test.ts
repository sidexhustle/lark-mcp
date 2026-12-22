import { describe, expect, it } from "vitest";
import { calendarTools } from "../../src/tools/calendar";
import { FakeLark, larkError } from "../helpers/fake-lark";

describe("lark_calendar tools", () => {
  it("lists recurring-expanded events on the primary calendar", async () => {
    const lark = new FakeLark()
      .on("POST", "/open-apis/calendar/v4/calendars/primary", () => ({ calendar_id: "cal_1" }))
      .on("GET", "/open-apis/calendar/v4/calendars/cal_1/events/instance_view", () => ({
        items: [{
          event_id: "evt_1", summary: "Planning",
          start_time: { timestamp: "1700000000", timezone: "UTC" },
          end_time: { timestamp: "1700003600", timezone: "UTC" },
          location: { name: "HQ" }, attendees: [{ type: "user" }],
          vchat: { meeting_url: "https://meet.test/1" }, status: "confirmed", app_link: "https://lark.test/event",
        }],
      }));
    const tool = calendarTools.find((t) => t.name === "lark_calendar_list_events")!;
    const res = await tool.handler({ start_time: 1700000000, end_time: 1700086400 }, lark.ctx());
    expect(res.structuredContent).toMatchObject({
      calendar_id: "cal_1",
      events: [{ event_id: "evt_1", summary: "Planning", attendee_count: 1, meeting_link: "https://meet.test/1" }],
    });
    expect(lark.calls[1]?.query).toEqual({ start_time: "1700000000", end_time: "1700086400" });
  });

  it("creates an event and adds open_id, email and chat attendees", async () => {
    const lark = new FakeLark()
      .on("POST", "/open-apis/calendar/v4/calendars/primary", () => ({ calendar: { calendar_id: "cal_1" } }))
      .on("POST", "/open-apis/calendar/v4/calendars/cal_1/events", (req) => {
        expect(req.body).toMatchObject({
          summary: "Test",
          start_time: { timestamp: "1699978400", timezone: "Asia/Shanghai" },
          need_notification: true,
          vchat: { vc_type: "vc" },
        });
        return { event: { event_id: "evt_1", app_link: "https://lark.test/event" } };
      })
      .on("POST", "/open-apis/calendar/v4/calendars/cal_1/events/evt_1/attendees", (req) => {
        expect(req.body).toEqual({
          attendees: [
            { type: "user", user_id: "ou_a" },
            { type: "third_party", third_party_email: "a@example.com" },
            { type: "chat", chat_id: "oc_b" },
          ],
          need_notification: true,
        });
        return {};
      });
    const tool = calendarTools.find((t) => t.name === "lark_calendar_create_event")!;
    const res = await tool.handler({
      summary: "Test", start: "2023-11-15T00:13:20+08:00", end: "2023-11-15T01:13:20+08:00",
      timezone: "Asia/Shanghai", open_ids: ["ou_a"], emails: ["a@example.com"], chat_ids: ["oc_b"], with_meeting: true,
    }, lark.ctx());
    expect(res.structuredContent).toEqual({ event_id: "evt_1", calendar_id: "cal_1", app_link: "https://lark.test/event" });
  });

  it("validates range and propagates freebusy Lark errors", async () => {
    const tool = calendarTools.find((t) => t.name === "lark_calendar_list_events")!;
    const lark = new FakeLark();
    await expect(tool.handler({ start_time: 100, end_time: 4000000 }, lark.ctx())).rejects.toThrow("exceeds 40 days");

    const freebusy = calendarTools.find((t) => t.name === "lark_calendar_freebusy")!;
    const errorLark = new FakeLark().on("POST", "/open-apis/calendar/v4/freebusy/batch", () => {
      throw larkError(19002, "denied", ["calendar:calendar.event:read"]);
    });
    await expect(freebusy.handler({ open_ids: ["ou_a"], start_time: 1700000000, end_time: 1700086400 }, errorLark.ctx()))
      .rejects.toMatchObject({ code: 19002, missingScopes: ["calendar:calendar.event:read"] });
  });

  it("updates and deletes events", async () => {
    const lark = new FakeLark()
      .on("PATCH", "/open-apis/calendar/v4/calendars/cal_1/events/evt_1", (req) => {
        expect(req.body).toMatchObject({ summary: "Changed", need_notification: false });
        return { event: { app_link: "https://lark.test/event" } };
      })
      .on("POST", "/open-apis/calendar/v4/calendars/cal_1/events/evt_1/attendees/batch_delete", () => ({}))
      .on("DELETE", "/open-apis/calendar/v4/calendars/cal_1/events/evt_1", () => ({}));
    const update = calendarTools.find((t) => t.name === "lark_calendar_update_event")!;
    await update.handler({ calendar_id: "cal_1", event_id: "evt_1", summary: "Changed", remove_attendee_ids: ["oc_a"], notify: false }, lark.ctx());
    const remove = calendarTools.find((t) => t.name === "lark_calendar_delete_event")!;
    await remove.handler({ calendar_id: "cal_1", event_id: "evt_1", notify: false }, lark.ctx());
  });
});
