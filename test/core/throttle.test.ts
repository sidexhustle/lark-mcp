import { describe, expect, it } from "vitest";
import { ipBucket } from "../../src/lib/throttle";

describe("ipBucket", () => {
  it("keeps IPv4 addresses and groups IPv6 by /64", () => {
    expect(ipBucket("203.0.113.9")).toBe("203.0.113.9");
    expect(ipBucket("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("2001:0db8:0001:0002:ffff:0:0:9")).toBe("2001:db8:1:2::/64");
    expect(ipBucket("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(ipBucket("::1")).toBe("0:0:0:0::/64");
    expect(ipBucket("::ffff:198.51.100.4")).toBe("198.51.100.4");
    expect(ipBucket("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
  });
});
