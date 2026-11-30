import { describe, it, expect, vi } from "vitest";
import { matchMailerLiteGroups, parseMailerLiteConfig, addToMailerLiteGroup } from "./buyers";

const AIPL = "aipl-site";
const rules = [
  { site_id: AIPL, group_id: "100", product_name_prefix: ["AI Profit Lab", "Webinar Ponuda"], stripe_product: "apl_membership" },
  { site_id: "woo-site", group_id: "100", product_name_prefix: "AI Profit Lab", woo_product_id: [44806, 45521] },
];

describe("matchMailerLiteGroups", () => {
  it("matches a line name prefix, case-insensitive", () => {
    expect(matchMailerLiteGroups({ site_id: AIPL, woo_data: {}, item_names: ["ai profit lab 47€"] }, rules)).toEqual(["100"]);
  });
  it("ignores other products on the same site", () => {
    expect(matchMailerLiteGroups({ site_id: AIPL, woo_data: {}, item_names: ["500 Ai Skillova"] }, rules)).toEqual([]);
  });
  it("matches a cached Stripe product when the line has a generic name", () => {
    const wd = { _orderly_lines: [{ product: "apl_membership", price: "price_x" }] };
    expect(matchMailerLiteGroups({ site_id: AIPL, woo_data: wd, item_names: ["Subscription creation"] }, rules)).toEqual(["100"]);
  });
  it("matches a Woo product id (order bump) and respects site scoping", () => {
    const wd = { line_items: [{ product_id: 45521 }] };
    expect(matchMailerLiteGroups({ site_id: "woo-site", woo_data: wd, item_names: ["Bonus"] }, rules)).toEqual(["100"]);
    expect(matchMailerLiteGroups({ site_id: "other", woo_data: wd, item_names: ["AI Profit Lab"] }, rules)).toEqual([]);
  });
});

describe("parseMailerLiteConfig", () => {
  it("defaults to disabled and drops rules without a group", () => {
    expect(parseMailerLiteConfig(null)).toEqual({ enabled: false, enabled_from: null, rules: [] });
    expect(parseMailerLiteConfig({ enabled: true, rules: [{ group_id: "" }, { group_id: "5" }] }).rules).toEqual([{ group_id: "5" }]);
  });
});

const res = (status: number, body: unknown = {}) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

describe("addToMailerLiteGroup", () => {
  it("only assigns the group for an existing subscriber (no fields, no status)", async () => {
    const f = vi.fn().mockReturnValueOnce(res(200, { data: { id: "777" } })).mockReturnValueOnce(res(200));
    await addToMailerLiteGroup("k", { email: "A@x.com", name: "Ana Anić", groupId: "100" }, f);
    expect(f).toHaveBeenCalledTimes(2);
    expect(f.mock.calls[1][0]).toBe("https://connect.mailerlite.com/api/subscribers/777/groups/100");
    expect(f.mock.calls[1][1].body).toBeUndefined();
  });
  it("creates a new subscriber with the first name in the group", async () => {
    const f = vi.fn().mockReturnValueOnce(res(404)).mockReturnValueOnce(res(201));
    await addToMailerLiteGroup("k", { email: "b@x.com", name: "Bojan Bojić", groupId: "100" }, f);
    expect(JSON.parse(f.mock.calls[1][1].body)).toEqual({ email: "b@x.com", groups: ["100"], fields: { name: "Bojan" } });
  });
  it("throws on a MailerLite error", async () => {
    const f = vi.fn().mockReturnValueOnce(res(500));
    await expect(addToMailerLiteGroup("k", { email: "c@x.com", name: "", groupId: "1" }, f)).rejects.toThrow(/lookup 500/);
  });
});
