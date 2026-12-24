# Proposed RouterOS commands for Stage 2: FOR REVIEW, NOT EXECUTED

> **None of these commands has been run on the CHR.** DSH has not changed the router. Run them only after explicit approval, by hand, from the CHR console (`virsh -c qemu:///system console dsh-chr`) as your administrator. Don't run them from a shell that records history.

The groups are independent. Approving group A doesn't approve B or C.

---

## A. The separate provisioning account, created disabled

Required before `ROUTEROS_PROVISIONING_ENABLED` and `ROUTEROS_ALLOW_MUTATIONS` can do anything. Read section 8 of [ROUTEROS_API.md](ROUTEROS_API.md) first: `write` is broad and is not limited to HotSpot menus.

**1. Generate the password on the host**, then store it in your password manager and in `.env.local` as `ROUTEROS_PROVISION_PASSWORD`:

```
openssl rand -hex 24
```

**2. Create the group:** `api,read,write` only. There is no `policy`, `sensitive`, `reboot`, `ssh`, `ftp`, `winbox`, `web`, `password`, `test`, `sniff`, `romon` or `rest-api`.

```
/user group add name=dsh-provision policy=api,read,write comment="DSH backend: HotSpot provisioning (Stage 2)"
```

**3. Create the user disabled**, limited to the management host, with its own password:

```
/user add name=dsh_provision group=dsh-provision address=10.99.0.1/32 disabled=yes comment="DSH provisioning (disabled until approved)"
/user set dsh_provision password="PASTE-THE-GENERATED-HEX-HERE"
/console clear-history
```

**4. Optional:** log account activity, so every login and change by this account is visible.

```
/system logging add topics=account action=memory
```

**5. Verify:**

```
/user group print detail where name=dsh-provision
/user print detail where name=dsh_provision
```

Expected: policy `api,read,write`, `address=10.99.0.1/32`, `disabled=yes`. The existing `dsh_api` account is not touched.

**Enable later, only when live provisioning is approved:**

```
/user enable dsh_provision
```

**Rollback:**

```
/user remove [find name=dsh_provision]
/user group remove [find name=dsh-provision]
```

**What DSH would do with this account** (the client allowlist; nothing else is ever sent): `/ip/hotspot/user/add`, `/ip/hotspot/user/set` (password, `disabled`, `limit-uptime`), `/ip/hotspot/user/remove`, `/ip/hotspot/active/login`, `/ip/hotspot/active/remove` and, since Stage 2A, `/ip/hotspot/cookie/remove`. Each is limited to DSH's own `dsh-<session>` users and their cookies and logins. See section 16 of [ROUTEROS_API.md](ROUTEROS_API.md).

**Not verified:** whether `/ip/hotspot/active/login` needs any policy beyond `write` on RouterOS 7.24.8. Check this on the lab CHR during the approved live test.

---

## B. HotSpot user profiles, one per DSH package (reviewed 2026-12-23)

The values come from `wifi_packages` in `dsh_db`. Profile names are the packages' `gateway_profile_name` values; DSH looks profiles up by exactly these names.

| Package (slug) | Duration | Profile |
| --- | --- | --- |
| Quick Connect (`quick-connect`) | 60 min | `dsh-quick-connect` |
| Standard (`standard`) | 120 min | `dsh-standard` |
| Extended (`extended`) | 240 min | `dsh-extended` |
| Day Pass (`day-pass`) | 480 min | `dsh-day-pass` |
| Full Day (`full-day`) | 1440 min | `dsh-full-day` |

No package has speed limits or a data cap, so there is no `rate-limit` and no byte limit. `keepalive-timeout`, `idle-timeout` and the other properties stay at RouterOS defaults.

**Read-only checks first:**

```
/ip hotspot user profile print detail
:put [:len [/ip hotspot user profile find where name~"^dsh-"]]
```

**Creation.** Each line creates its profile only if no profile of that name exists, so running the block again changes nothing. `comment=` is left out: the default profile on 7.24.8 shows no comment property, so support is unverified.

```
:if ([:len [/ip hotspot user profile find where name="dsh-quick-connect"]] = 0) do={ /ip hotspot user profile add name="dsh-quick-connect" shared-users=1 session-timeout=1h mac-cookie-timeout=1h } else={ :put "dsh-quick-connect exists: not changed" }
:if ([:len [/ip hotspot user profile find where name="dsh-standard"]] = 0) do={ /ip hotspot user profile add name="dsh-standard" shared-users=1 session-timeout=2h mac-cookie-timeout=2h } else={ :put "dsh-standard exists: not changed" }
:if ([:len [/ip hotspot user profile find where name="dsh-extended"]] = 0) do={ /ip hotspot user profile add name="dsh-extended" shared-users=1 session-timeout=4h mac-cookie-timeout=4h } else={ :put "dsh-extended exists: not changed" }
:if ([:len [/ip hotspot user profile find where name="dsh-day-pass"]] = 0) do={ /ip hotspot user profile add name="dsh-day-pass" shared-users=1 session-timeout=8h mac-cookie-timeout=8h } else={ :put "dsh-day-pass exists: not changed" }
:if ([:len [/ip hotspot user profile find where name="dsh-full-day"]] = 0) do={ /ip hotspot user profile add name="dsh-full-day" shared-users=1 session-timeout=1d mac-cookie-timeout=1d } else={ :put "dsh-full-day exists: not changed" }
```

**Verify:** five profiles, each with `shared-users=1` and the matching durations. DSH's preview endpoint then reports `PROFILE_OK`.

```
/ip hotspot user profile print detail where name~"^dsh-"
```

**Rollback:** only DSH profiles that no HotSpot user references.

```
/ip hotspot user profile remove [find where name~"^dsh-(quick-connect|standard|extended|day-pass|full-day)\$"]
```

If a package's duration or speeds change in DSH, update the matching profile by hand. DSH refuses to provision against a mismatched profile and never edits profiles itself.

---

## C. HotSpot network: OUTLINE ONLY, needs its own approval

**This group is prohibited in the current stage.** It needs a customer-facing interface, DHCP, NAT and firewall changes. Stage 2 is not a request to do any of it. It is listed only so the dependency is clear: device verification answers `HOTSPOT_NOT_CONFIGURED` until it exists.

A later, separately approved milestone would:
1. Attach a second virtual NIC (or VLAN) for customers. This needs a host bridge decision and does not touch `eno1` without approval.
2. Add an IP pool and DHCP server for the hotspot subnet (for example `10.5.50.0/24`), and set `HOTSPOT_CLIENT_SUBNETS` to match.
3. Create a HotSpot server named, for example, `dsh-hotspot`, and set `ROUTEROS_HOTSPOT_SERVER=dsh-hotspot`. Its login page redirects to the DSH portal (`docs/CAPTIVE_PORTAL.md`), with walled-garden entries for the portal only.
   - **Stage 2A recommendation:** its server profile should use `login-by=http-chap` only, **without** `cookie` or `mac-cookie`. Every new login then goes through DSH, which refuses expired and revoked passes, so expiry stays fail-closed even while DSH is down. Reconnection is handled by DSH (section 16 of [ROUTEROS_API.md](ROUTEROS_API.md)). Enabling cookie logins trades this for instant router-side reconnection, and a returning device can then overrun its expiry by its offline time while DSH is down.
4. Add WAN, NAT and firewall rules for authorised clients only, keeping management isolated.
5. Run an end-to-end lab test with one device:
   1. verify
   2. preview
   3. enable `dsh_provision`, `ROUTEROS_PROVISIONING_ENABLED` and `ROUTEROS_ALLOW_MUTATIONS`
   4. provision
   5. confirm access
   6. revoke
   7. expire
