//! The app's secrets and the person's name, in dataDir/config.json, readable by its owner only.

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::sync::Mutex;

use crate::json::{Obj, Value};
use crate::util::{Result, at, lock, make_dirs, new_id, new_token, on_disk, other, read_json, to_file, write_atomic_mode};
use crate::{log_error, object};

pub struct Config {
    path: String,
    pub session_token: String,
    pub mcp_token: String,
    pub page_key: String,
    changing: Mutex<Changing>,
}

#[derive(Clone)]
struct Changing {
    me: Value,
    /// False only until the first start has had its chance to copy the sample project in.
    started: bool,
}

fn person(saved: Option<&Value>) -> Option<Value> {
    let text = |key: &str| saved?.get(key)?.str().filter(|s| !s.is_empty()).map(str::to_owned);
    if saved?.get("kind")?.str() != Some("person") {
        return None;
    }
    Some(object! { "id" => text("id")?, "name" => text("name")?, "kind" => "person" }.into())
}

impl Config {
    pub fn open(data_dir: &str) -> Result<Config> {
        make_dirs(data_dir)?;
        let path = format!("{data_dir}/config.json");
        let saved = read_json(&path).unwrap_or_else(|_| {
            log_error!("config.json is damaged. New tokens were made; connect Claude again.");
            None
        });
        let saved = match saved {
            None | Some(Value::Null) => Obj::new(),
            Some(Value::Obj(saved)) => saved,
            Some(_) => return Err(other("config.json does not hold settings.")),
        };
        let token = |key: &str| {
            saved.get(key).and_then(Value::str).filter(|t| t.chars().count() >= 32).map_or_else(new_token, str::to_owned)
        };
        let config = Config {
            path,
            session_token: token("sessionToken"),
            mcp_token: token("mcpToken"),
            page_key: token("pageKey"),
            changing: Mutex::new(Changing {
                me: person(saved.get("me"))
                    .unwrap_or_else(|| object! { "id" => new_id("u"), "name" => "Reviewer", "kind" => "person" }.into()),
                started: saved.get("started") == Some(&Value::Bool(true)),
            }),
        };
        config.save(|_| {})?;
        fs::set_permissions(on_disk(&config.path), fs::Permissions::from_mode(0o600)).map_err(at("chmod", &config.path))?;
        Ok(config)
    }

    fn save(&self, change: impl FnOnce(&mut Changing)) -> Result<()> {
        let mut now = lock(&self.changing);
        let mut next = now.clone();
        change(&mut next);
        let all = object! {
            "sessionToken" => self.session_token.as_str(), "mcpToken" => self.mcp_token.as_str(), "pageKey" => self.page_key.as_str(),
            "me" => next.me.clone(), "started" => next.started,
        };
        write_atomic_mode(&self.path, &to_file(&all.into()), 0o600)?;
        *now = next;
        Ok(())
    }

    pub fn me(&self) -> Value {
        lock(&self.changing).me.clone()
    }

    pub fn started(&self) -> bool {
        lock(&self.changing).started
    }

    pub fn set_started(&self) -> Result<()> {
        self.save(|c| c.started = true)
    }

    pub fn rename(&self, name: &str) -> Result<Value> {
        self.save(|c| {
            if let Value::Obj(me) = &mut c.me {
                me.set("name", name);
            }
        })?;
        Ok(self.me())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::read_text;
    use crate::util::tests::TempDir;

    #[test]
    fn secrets_survive_and_damage_makes_new_ones() {
        let dir = TempDir::new();
        let path = format!("{}/config.json", dir.0);
        let first = Config::open(&dir.0).unwrap();
        assert_eq!(first.session_token.len(), 43);
        first.set_started().unwrap();
        first.rename("שי").unwrap();
        let before = read_text(&path).unwrap();
        let again = Config::open(&dir.0).unwrap();
        assert_eq!(read_text(&path).unwrap(), before);
        assert!(again.started() && again.me().get("name").unwrap().str() == Some("שי"));
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        fs::write(&path, "{ nope").unwrap();
        assert_ne!(Config::open(&dir.0).unwrap().mcp_token, first.mcp_token);
    }
}
