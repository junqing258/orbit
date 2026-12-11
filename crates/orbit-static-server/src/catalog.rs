use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use percent_encoding::{utf8_percent_encode, AsciiSet, CONTROLS};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::StaticServerError;

/// Percent-encoding set for URL path segments (keeps unreserved RFC 3986 chars intact).
const PATH_SEGMENT_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'/')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'`')
    .add(b'{')
    .add(b'}');

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StaticSiteEntry {
    pub slug: String,
    pub name: String,
    pub kind: String, // "directory" | "file"
    pub url: String,
    pub entry_path: String,
    pub full_path: String,
    pub updated_at: i64,
    pub size_bytes: u64,
}

pub fn default_sites_dir() -> Result<PathBuf, StaticServerError> {
    let base = dirs::data_local_dir()
        .ok_or_else(|| StaticServerError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "unable to resolve local data directory",
        )))?;
    let dir = base.join("Orbit").join("sites");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn encode_segment(segment: &str) -> String {
    utf8_percent_encode(segment, PATH_SEGMENT_ENCODE_SET).to_string()
}

fn file_mtime_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn dir_stats(dir: &Path, depth: usize, files_seen: &mut usize) -> (u64, i64) {
    const MAX_DEPTH: usize = 6;
    const MAX_FILES: usize = 500;
    if depth > MAX_DEPTH || *files_seen >= MAX_FILES {
        return (0, 0);
    }

    let mut total_size = 0u64;
    let mut latest_mtime = dir
        .metadata()
        .map(|m| file_mtime_ms(&m))
        .unwrap_or(0);

    let Ok(entries) = std::fs::read_dir(dir) else {
        return (total_size, latest_mtime);
    };

    for entry in entries.flatten() {
        if *files_seen >= MAX_FILES {
            break;
        }
        let name = entry.file_name();
        if name.to_string_lossy().starts_with('.') {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        let mtime = file_mtime_ms(&meta);
        if mtime > latest_mtime {
            latest_mtime = mtime;
        }
        if meta.is_file() {
            *files_seen += 1;
            total_size = total_size.saturating_add(meta.len());
        } else if meta.is_dir() {
            let (child_size, child_mtime) = dir_stats(&entry.path(), depth + 1, files_seen);
            total_size = total_size.saturating_add(child_size);
            if child_mtime > latest_mtime {
                latest_mtime = child_mtime;
            }
        }
    }

    (total_size, latest_mtime)
}

fn find_directory_entry_html(dir: &Path) -> Option<String> {
    for candidate in ["index.html", "index.htm"] {
        if dir.join(candidate).is_file() {
            return Some(candidate.to_string());
        }
    }
    let mut html_files: Vec<String> = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                return None;
            }
            let path = e.path();
            let ext = path.extension()?.to_str()?.to_ascii_lowercase();
            if path.is_file() && matches!(ext.as_str(), "html" | "htm") {
                Some(name)
            } else {
                None
            }
        })
        .collect();
    html_files.sort();
    html_files.into_iter().next()
}

pub fn list_sites(root_dir: &Path, base_url: &str) -> Result<Vec<StaticSiteEntry>, StaticServerError> {
    if !root_dir.exists() {
        return Ok(Vec::new());
    }
    let trimmed_base = base_url.trim_end_matches('/');
    let mut sites = Vec::new();

    for entry in std::fs::read_dir(root_dir)?.flatten() {
        let raw_name = entry.file_name().to_string_lossy().into_owned();
        if raw_name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };

        if meta.is_dir() {
            let Some(entry_html) = find_directory_entry_html(&path) else {
                continue;
            };
            let mut files_seen = 0;
            let (size_bytes, updated_at) = dir_stats(&path, 0, &mut files_seen);
            let encoded_slug = encode_segment(&raw_name);
            let url = if entry_html == "index.html" || entry_html == "index.htm" {
                format!("{trimmed_base}/{encoded_slug}/")
            } else {
                format!("{trimmed_base}/{encoded_slug}/{}", encode_segment(&entry_html))
            };
            sites.push(StaticSiteEntry {
                slug: raw_name.clone(),
                name: raw_name.clone(),
                kind: "directory".to_string(),
                url,
                entry_path: format!("{raw_name}/{entry_html}"),
                full_path: path.to_string_lossy().into_owned(),
                updated_at,
                size_bytes,
            });
        } else if meta.is_file() {
            let is_html = path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| matches!(e.to_ascii_lowercase().as_str(), "html" | "htm"))
                .unwrap_or(false);
            if !is_html {
                continue;
            }
            let url = format!("{trimmed_base}/{}", encode_segment(&raw_name));
            sites.push(StaticSiteEntry {
                slug: raw_name.clone(),
                name: raw_name.clone(),
                kind: "file".to_string(),
                url,
                entry_path: raw_name,
                full_path: path.to_string_lossy().into_owned(),
                updated_at: file_mtime_ms(&meta),
                size_bytes: meta.len(),
            });
        }
    }

    sites.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| a.slug.cmp(&b.slug)));
    Ok(sites)
}

fn sanitize_slug(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 40 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "page".to_string()
    } else {
        trimmed
    }
}

fn copy_dir_filtered(src: &Path, dst: &Path, depth: usize) -> Result<(), StaticServerError> {
    if depth > 8 {
        return Ok(());
    }
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)?.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.starts_with('.') || name_str == "node_modules" || name_str == "target" {
            continue;
        }
        let src_path = entry.path();
        let dst_path = dst.join(&name);
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            copy_dir_filtered(&src_path, &dst_path, depth + 1)?;
        } else if file_type.is_file() {
            std::fs::copy(&src_path, &dst_path)?;
        }
    }
    Ok(())
}

/// Publishes a local HTML file or static directory into `root_dir` and returns its entry with LAN URL.
pub fn publish_local_path(
    root_dir: &Path,
    source_path: &Path,
    base_url: &str,
) -> Result<StaticSiteEntry, StaticServerError> {
    std::fs::create_dir_all(root_dir)?;
    let canonical_src = source_path.canonicalize().map_err(|err| {
        StaticServerError::InvalidPath(format!("无法访问源文件「{}」：{err}", source_path.display()))
    })?;
    let canonical_root = root_dir.canonicalize()?;

    // If the file is already inside sites_root, return its existing URL directly without duplicating.
    if canonical_src.starts_with(&canonical_root) && canonical_src != canonical_root {
        let rel = canonical_src
            .strip_prefix(&canonical_root)
            .map_err(|_| StaticServerError::InvalidPath("路径解析失败".into()))?;
        let first_component = rel
            .components()
            .next()
            .and_then(|c| c.as_os_str().to_str())
            .ok_or_else(|| StaticServerError::InvalidPath("无效的站点路径".into()))?;
        if let Some(existing) = list_sites(&canonical_root, base_url)?
            .into_iter()
            .find(|s| s.slug == first_component)
        {
            return Ok(existing);
        }
    }

    let stem = canonical_src
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("page");
    let short_id = &Uuid::new_v4().simple().to_string()[..6];
    let slug = format!("{}-{short_id}", sanitize_slug(stem));
    let dest_dir = canonical_root.join(&slug);
    std::fs::create_dir_all(&dest_dir)?;

    if canonical_src.is_file() {
        let ext = canonical_src
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        if !matches!(ext.as_str(), "html" | "htm") {
            let _ = std::fs::remove_dir_all(&dest_dir);
            return Err(StaticServerError::InvalidPath(
                "仅支持发布 .html / .htm 文件或包含静态网页的目录".into(),
            ));
        }
        std::fs::copy(&canonical_src, dest_dir.join("index.html"))?;
    } else if canonical_src.is_dir() {
        copy_dir_filtered(&canonical_src, &dest_dir, 0)?;
        if find_directory_entry_html(&dest_dir).is_none() {
            let _ = std::fs::remove_dir_all(&dest_dir);
            return Err(StaticServerError::InvalidPath(
                "所选目录内未找到 .html 页面文件".into(),
            ));
        }
    } else {
        let _ = std::fs::remove_dir_all(&dest_dir);
        return Err(StaticServerError::InvalidPath("不支持的文件类型".into()));
    }

    list_sites(&canonical_root, base_url)?
        .into_iter()
        .find(|s| s.slug == slug)
        .ok_or_else(|| StaticServerError::InvalidPath("发布后未能索引静态站点".into()))
}

pub fn delete_site(root_dir: &Path, slug: &str) -> Result<(), StaticServerError> {
    if slug.is_empty()
        || slug.starts_with('.')
        || slug.contains('/')
        || slug.contains('\\')
        || slug.contains("..")
    {
        return Err(StaticServerError::InvalidPath(format!("非法的站点名称: {slug}")));
    }

    let canonical_root = root_dir.canonicalize()?;
    let target = canonical_root.join(slug);
    let canonical_target = target
        .canonicalize()
        .map_err(|_| StaticServerError::InvalidPath(format!("站点不存在: {slug}")))?;
    if !canonical_target.starts_with(&canonical_root) || canonical_target == canonical_root {
        return Err(StaticServerError::InvalidPath("拒绝越权删除路径".into()));
    }

    if canonical_target.is_dir() {
        std::fs::remove_dir_all(&canonical_target)?;
    } else {
        std::fs::remove_file(&canonical_target)?;
    }
    Ok(())
}

pub fn clear_sites(root_dir: &Path) -> Result<usize, StaticServerError> {
    if !root_dir.exists() {
        return Ok(0);
    }
    let mut removed = 0usize;
    for entry in std::fs::read_dir(root_dir)?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            std::fs::remove_dir_all(path)?;
            removed += 1;
        } else if path.is_file() {
            std::fs::remove_file(path)?;
            removed += 1;
        }
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_publishes_and_deletes_sites_safely() {
        let root = std::env::temp_dir().join(format!("orbit-catalog-{}", Uuid::new_v4()));
        let src_dir = std::env::temp_dir().join(format!("orbit-catalog-src-{}", Uuid::new_v4()));
        std::fs::create_dir_all(root.join("dashboard")).unwrap();
        std::fs::write(root.join("dashboard/index.html"), "<h1>Hi</h1>").unwrap();
        std::fs::write(root.join(".orbit-server.json"), "{}").unwrap();
        std::fs::create_dir_all(&src_dir).unwrap();
        let src_html = src_dir.join("Sales Report.html");
        std::fs::write(&src_html, "<html><body>report</body></html>").unwrap();

        let sites = list_sites(&root, "http://192.168.1.10:18420").unwrap();
        assert_eq!(sites.len(), 1);
        assert_eq!(sites[0].slug, "dashboard");
        assert_eq!(sites[0].url, "http://192.168.1.10:18420/dashboard/");

        let published = publish_local_path(&root, &src_html, "http://192.168.1.10:18420").unwrap();
        assert!(published.slug.starts_with("sales-report-"));
        assert!(published.url.starts_with("http://192.168.1.10:18420/sales-report-"));
        assert!(published.url.ends_with('/'));

        assert!(delete_site(&root, "../escape").is_err());
        assert!(delete_site(&root, ".orbit-server.json").is_err());
        delete_site(&root, &published.slug).unwrap();
        assert_eq!(list_sites(&root, "http://192.168.1.10:18420").unwrap().len(), 1);

        let cleared = clear_sites(&root).unwrap();
        assert_eq!(cleared, 1);
        assert!(root.join(".orbit-server.json").exists());

        let _ = std::fs::remove_dir_all(root);
        let _ = std::fs::remove_dir_all(src_dir);
    }
}
