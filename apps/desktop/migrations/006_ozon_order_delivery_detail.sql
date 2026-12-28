-- M6 为只读 Ozon 订单详情保留配送来源与平台事件时间。
ALTER TABLE channel_order_postings ADD COLUMN delivery_method_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(delivery_method_json));
ALTER TABLE channel_order_postings ADD COLUMN analytics_data_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(analytics_data_json));
ALTER TABLE channel_order_postings ADD COLUMN in_process_at TEXT;
ALTER TABLE channel_order_postings ADD COLUMN shipment_date TEXT;
ALTER TABLE channel_order_postings ADD COLUMN delivering_date TEXT;
ALTER TABLE channel_order_postings ADD COLUMN tracking_number TEXT;
