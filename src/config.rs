//! `~/.config/hya/bundles/anyin233/agy.toml`, as the host hands it over in JSON form.

use std::net::SocketAddr;
use std::path::PathBuf;

use serde_json::Value;

pub const DEFAULT_LISTEN: &str = "127.0.0.1:47811";

#[derive(Debug, PartialEq)]
pub struct Config {
    pub listen: SocketAddr,
    pub agy: PathBuf,
    pub api_key: Option<String>,
}

impl Config {
    pub fn parse(value: Value) -> Result<Self, String> {
        let table = match value {
            Value::Null => serde_json::Map::new(),
            Value::Object(t) => t,
            _ => return Err("the config must be a table".into()),
        };
        let string = |key: &str| match table.get(key) {
            None => Ok(None),
            Some(Value::String(s)) if !s.is_empty() => Ok(Some(s.clone())),
            Some(_) => Err(format!("`{key}` must be a nonempty string")),
        };
        for key in table.keys() {
            if !matches!(key.as_str(), "listen" | "agy" | "api_key") {
                return Err(format!("unknown key `{key}`"));
            }
        }
        let listen = string("listen")?.unwrap_or_else(|| DEFAULT_LISTEN.into());
        let listen: SocketAddr = listen
            .parse()
            .map_err(|e| format!("`listen` = {listen:?}: {e}"))?;
        // The endpoint runs agy on the user's account; keep it off the network.
        if listen.port() == 0 {
            return Err("`listen` needs a fixed port: hya's `base_url` names it".into());
        }
        if !listen.ip().is_loopback() {
            return Err(format!(
                "`listen` must be a loopback address, not {}",
                listen.ip()
            ));
        }
        Ok(Self {
            listen,
            agy: string("agy")?.unwrap_or_else(|| "agy".into()).into(),
            api_key: string("api_key")?,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn defaults_and_validation() {
        let c = Config::parse(Value::Null).unwrap();
        assert_eq!(c.listen.to_string(), DEFAULT_LISTEN);
        assert_eq!(c.agy, PathBuf::from("agy"));
        assert_eq!(c.api_key, None);
        let c = Config::parse(json!({"listen": "[::1]:9000", "agy": "/opt/agy", "api_key": "k"}))
            .unwrap();
        assert_eq!((c.listen.port(), c.api_key.as_deref()), (9000, Some("k")));
        assert!(
            Config::parse(json!({"listen": "0.0.0.0:9000"}))
                .unwrap_err()
                .contains("loopback")
        );
        assert!(
            Config::parse(json!({"port": 1}))
                .unwrap_err()
                .contains("unknown key")
        );
        assert!(Config::parse(json!({"agy": 3})).is_err());
        assert!(Config::parse(json!({"api_key": ""})).is_err());
        assert!(Config::parse(json!({"listen": "127.0.0.1:0"})).is_err());
    }
}
