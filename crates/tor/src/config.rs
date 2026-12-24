// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Copyright 2026 Anton (darkcite)
//! arti configuration for Tor mode: the Snowflake bridges at placeholder addresses, nothing on
//! disk (in-memory state, ephemeral keystore), and, for the offline lab only, the private
//! network's authorities and fallbacks (chutney's `arti.toml`).

use crate::net::BRIDGE_ADDRS;
use arti_client::config::TorClientConfigBuilder;
use arti_client::TorClientConfig;

/// The least time a circuit gets before it counts as failed. arti learns a timeout from its build
/// times, in a fast network down to a few milliseconds more than they took. A page stalls longer
/// than that: its one thread also draws and decrypts, a hidden tab's timers fire once a second,
/// and proof-of-work Workers compete for the processor. Then every circuit "timed out", and a
/// board's host or poster was cut off for minutes.
const CIRCUIT_TIMEOUT_MIN_MS: u32 = 2_500;

/// Builds the client configuration. `bridge_fps`: the Snowflake bridges' RSA fingerprints
/// (1 to 4; bridge `i` is dialled at `BRIDGE_ADDRS[i]`).
/// `network_toml`: extra TOML (the lab's `[tor_network]`, `[path_rules]`, `[address_filter]`),
/// empty for the real Tor network. `storage_root`: only native test builds touch it (their
/// directory cache is SQLite); in the browser the patched stores keep everything in memory.
pub fn build(bridge_fps: &[String], network_toml: &str, storage_root: &str) -> Result<TorClientConfig, String> {
    if bridge_fps.is_empty() || bridge_fps.len() > BRIDGE_ADDRS.len() {
        return Err("config: 1 to 4 Snowflake bridges".into());
    }
    // Interpolated into TOML below: 40 hex digits and nothing else, whoever calls (security
    // audit I-3: the lab page's API passed them unchecked).
    if !bridge_fps.iter().all(|f| f.len() == 40 && f.bytes().all(|b| b.is_ascii_hexdigit())) {
        return Err("config: a bridge fingerprint must be 40 hexadecimal digits".into());
    }
    let bridges: Vec<String> = bridge_fps.iter().zip(BRIDGE_ADDRS).map(|(fp, a)| format!("\"{a} ${fp}\"")).collect();
    let base = format!(
        r#"
[storage]
cache_dir = "{root}/cache"
state_dir = "{root}/state"
[storage.keystore]
enabled = true
primary.kind = "ephemeral"
[bridges]
enabled = true
bridges = [{bridges}]
[override_net_params]
cbtmintimeout = {CIRCUIT_TIMEOUT_MIN_MS}
"#,
        bridges = bridges.join(", "),
        root = storage_root
    );
    let text = format!("{base}\n{network_toml}");
    let value: toml::Value = toml::from_str(&text).map_err(|e| format!("config: {e}"))?;
    let builder: TorClientConfigBuilder = value.try_into().map_err(|e| format!("config: {e}"))?;
    builder.build().map_err(|e| format!("config: {e}"))
}
