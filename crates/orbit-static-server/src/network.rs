use std::collections::BTreeSet;
use std::net::{IpAddr, Ipv4Addr, UdpSocket};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LanCandidate {
    pub ip: String,
    pub interface: String,
    pub is_preferred: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedHost {
    pub host: String,
    pub lan_available: bool,
    pub candidates: Vec<LanCandidate>,
}

fn is_rfc1918_private(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168)
}

/// RFC 2544 benchmarking block (`198.18.0.0/15`), widely used by Clash / Mihomo / Surge TUN Fake-IP.
fn is_fake_ip_tun_range(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 198 && (b == 18 || b == 19)
}

/// RFC 6598 CGNAT (`100.64.0.0/10`), commonly used by Tailscale / overlay VPNs.
fn is_cgnat_overlay(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 100 && (64..=127).contains(&b)
}

fn is_usable_lan_ipv4(ip: Ipv4Addr) -> bool {
    !ip.is_loopback()
        && !ip.is_link_local()
        && !ip.is_unspecified()
        && !ip.is_multicast()
        && !ip.is_broadcast()
        && !is_fake_ip_tun_range(ip)
}

fn is_virtual_interface(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.starts_with("lo")
        || lower.starts_with("utun")
        || lower.starts_with("tun")
        || lower.starts_with("tap")
        || lower.starts_with("bridge")
        || lower.starts_with("docker")
        || lower.starts_with("veth")
        || lower.starts_with("virbr")
        || lower.starts_with("vmnet")
        || lower.starts_with("vboxnet")
        || lower.starts_with("awdl")
        || lower.starts_with("llw")
        || lower.starts_with("anpi")
        || lower.starts_with("tailscale")
        || lower.starts_with("wg")
        || lower.starts_with("zt")
}

/// Probes the OS routing table without sending any network packets.
fn probe_default_route_ipv4() -> Option<Ipv4Addr> {
    for target in ["8.8.8.8:80", "1.1.1.1:80", "223.5.5.5:80"] {
        if let Ok(socket) = UdpSocket::bind("0.0.0.0:0") {
            if socket.connect(target).is_ok() {
                if let Ok(local) = socket.local_addr() {
                    if let IpAddr::V4(ip) = local.ip() {
                        if is_usable_lan_ipv4(ip) && !is_cgnat_overlay(ip) {
                            return Some(ip);
                        }
                    }
                }
            }
        }
    }
    None
}

#[derive(Debug, Clone)]
struct RawInterfaceEntry {
    name: String,
    ip: Ipv4Addr,
    is_point_to_point: bool,
}

#[cfg(unix)]
fn enumerate_ipv4_interfaces() -> Vec<RawInterfaceEntry> {
    use std::ffi::CStr;

    let mut result = Vec::new();
    let mut addrs: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs allocates a linked list freed with freeifaddrs below.
    if unsafe { libc::getifaddrs(&mut addrs) } != 0 || addrs.is_null() {
        return result;
    }

    let mut current = addrs;
    while !current.is_null() {
        // SAFETY: `current` is a valid node from getifaddrs.
        let ifa = unsafe { &*current };
        let is_up = (ifa.ifa_flags as i32 & libc::IFF_UP) != 0;
        let is_running = (ifa.ifa_flags as i32 & libc::IFF_RUNNING) != 0;
        let is_loopback = (ifa.ifa_flags as i32 & libc::IFF_LOOPBACK) != 0;
        let is_point_to_point = (ifa.ifa_flags as i32 & libc::IFF_POINTOPOINT) != 0;

        if is_up && is_running && !is_loopback && !ifa.ifa_addr.is_null() && !ifa.ifa_name.is_null() {
            // SAFETY: ifa_addr is non-null; sa_family is valid to inspect.
            let family = unsafe { (*ifa.ifa_addr).sa_family as i32 };
            if family == libc::AF_INET {
                // SAFETY: family == AF_INET guarantees sockaddr_in layout.
                let sin = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
                let ip = Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
                if is_usable_lan_ipv4(ip) {
                    // SAFETY: ifa_name is a valid NUL-terminated C string.
                    let name = unsafe { CStr::from_ptr(ifa.ifa_name) }
                        .to_string_lossy()
                        .into_owned();
                    result.push(RawInterfaceEntry {
                        name,
                        ip,
                        is_point_to_point,
                    });
                }
            }
        }
        current = ifa.ifa_next;
    }

    // SAFETY: frees the list returned by getifaddrs.
    unsafe { libc::freeifaddrs(addrs) };
    result
}

#[cfg(not(unix))]
fn enumerate_ipv4_interfaces() -> Vec<RawInterfaceEntry> {
    Vec::new()
}

fn interface_score(
    name: &str,
    ip: Ipv4Addr,
    is_point_to_point: bool,
    routed: Option<Ipv4Addr>,
) -> i32 {
    let mut score = 0;
    let is_virtual = is_virtual_interface(name) || is_point_to_point;

    if is_virtual {
        score -= 200;
    } else {
        score += 100;
    }
    if is_rfc1918_private(ip) {
        score += 80;
    } else if is_cgnat_overlay(ip) {
        score -= 40;
    }
    if !is_virtual && Some(ip) == routed {
        score += 40;
    }
    if name == "en0"
        || name.starts_with("eth")
        || name.starts_with("wlan")
        || name.starts_with("wl")
    {
        score += 15;
    }
    score
}

pub fn detect_lan_candidates() -> Vec<LanCandidate> {
    let routed = probe_default_route_ipv4();
    let mut entries = enumerate_ipv4_interfaces();
    let mut seen_ips: BTreeSet<Ipv4Addr> = entries.iter().map(|e| e.ip).collect();

    if let Some(ip) = routed {
        if seen_ips.insert(ip) {
            entries.push(RawInterfaceEntry {
                name: "default-route".to_string(),
                ip,
                is_point_to_point: false,
            });
        }
    }

    entries.sort_by(|a, b| {
        interface_score(&b.name, b.ip, b.is_point_to_point, routed)
            .cmp(&interface_score(&a.name, a.ip, a.is_point_to_point, routed))
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.ip.cmp(&b.ip))
    });

    let mut deduped = Vec::new();
    let mut emitted = BTreeSet::new();
    for entry in entries {
        if emitted.insert(entry.ip) {
            deduped.push(LanCandidate {
                ip: entry.ip.to_string(),
                interface: entry.name,
                is_preferred: deduped.is_empty(),
            });
        }
    }
    deduped
}

pub fn resolve_advertised_host(bind_lan: bool, host_override: Option<&str>) -> ResolvedHost {
    let candidates = detect_lan_candidates();
    let override_host = host_override
        .map(str::trim)
        .filter(|value| !value.is_empty());

    if let Some(custom) = override_host {
        return ResolvedHost {
            host: custom.to_string(),
            lan_available: bind_lan && custom != "127.0.0.1" && !custom.eq_ignore_ascii_case("localhost"),
            candidates,
        };
    }

    if !bind_lan {
        return ResolvedHost {
            host: "127.0.0.1".to_string(),
            lan_available: false,
            candidates,
        };
    }

    if let Some(best) = candidates.first() {
        ResolvedHost {
            host: best.ip.clone(),
            lan_available: true,
            candidates,
        }
    } else {
        ResolvedHost {
            host: "127.0.0.1".to_string(),
            lan_available: false,
            candidates,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_override_takes_precedence() {
        let resolved = resolve_advertised_host(true, Some(" 192.168.50.10 "));
        assert_eq!(resolved.host, "192.168.50.10");
        assert!(resolved.lan_available);
    }

    #[test]
    fn local_only_mode_uses_loopback() {
        let resolved = resolve_advertised_host(false, None);
        assert_eq!(resolved.host, "127.0.0.1");
        assert!(!resolved.lan_available);
    }

    #[test]
    fn prefers_physical_rfc1918_over_virtual_and_tun_interfaces() {
        let physical = interface_score("en0", Ipv4Addr::new(192, 168, 31, 222), false, None);
        let virtual_if = interface_score(
            "utun4",
            Ipv4Addr::new(100, 64, 0, 5),
            true,
            Some(Ipv4Addr::new(100, 64, 0, 5)),
        );
        assert!(physical > virtual_if);
        assert!(!is_usable_lan_ipv4(Ipv4Addr::new(198, 18, 0, 1)));
        assert!(!is_usable_lan_ipv4(Ipv4Addr::new(198, 19, 255, 254)));
        assert!(is_usable_lan_ipv4(Ipv4Addr::new(192, 168, 31, 222)));
    }
}
