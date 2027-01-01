//! 应用数据目录布局与目录创建。
use std::{fs, io, path::{Path, PathBuf}};

#[derive(Clone, Debug)]
pub struct StoragePaths { pub root: PathBuf, pub config: PathBuf, pub database: PathBuf, pub media_products: PathBuf, pub media_ozon: PathBuf, pub imports: PathBuf, pub labels: PathBuf, pub logs: PathBuf }

impl StoragePaths {
    /// 创建 M1 需要的本地目录；目录名固定且不从外部输入拼接。
    pub fn initialize(app_data_dir: impl AsRef<Path>) -> io::Result<Self> {
        let root = app_data_dir.as_ref().to_path_buf();
        let media_products = root.join("media/products");
        let media_ozon = media_products.join("ozon");
        let imports = root.join("imports");
        let labels = root.join("labels");
        let logs = root.join("logs");
        for directory in [&root, &media_products, &media_ozon, &imports, &labels, &logs] { fs::create_dir_all(directory)?; }
        Ok(Self { config: root.join("config.json"), database: root.join("sellyond.sqlite3"), root, media_products, media_ozon, imports, labels, logs })
    }
}
