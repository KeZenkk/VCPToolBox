# 单轮工具输出预算（可选）

默认关闭。仅建议在可信、隔离的单用户实例上启用；本功能不是多租户访问控制。需启用 ToolCallRecordQuery 用于分页回查。

- IntraTurnGuard=on：仅对新生成的模型结果组做本轮精确去重、增量或临时分页，不重写既有历史。默认单段阈值 VCP_LOOP_PAGE_THRESHOLD_CHARS=28000，单位为 JS 字符而非 token 或字节；VCP_LOOP_PAGE_TTL_MINUTES=30。显式 delivery=full、ink=mark_history、工具回查、ProjectForge Query 与受限范围精读可豁免。临时页写失败回退原文。
- 通过 ToolCallRecordQuery(id="page-…", lines="1-80") 查询；到期或被容量清理后不再保证可读。过期不得自动重执行写操作。不要把页号放到公开记录中。
- 默认 DebugLog/loop-pages，建议通过 VCP_LOOP_PAGE_DIR 指向私有、不可公开下载的目录。页中保存工具输出原文，非加密；即使不开启审计库也会落盘。到期按访问/清扫机制处理，不是定时安全擦除。禁用时设 IntraTurnGuard=off 并重启，已有页需单独管理。
- 显式托管 FC 的桌面端可收到 archive_content，供本地保存未分页的工具内容；此字段不参与当轮模型请求。会增加客户端传输与存储，且下一轮是否回放由客户端决定。老客户端仍能收到 content，但可能只保存临时页。配套客户端见 https://github.com/Lutra23/VCPChat/pull/2 。
- 用例：node --test tests/intraTurnGuard.test.js tests/vcpReplayBudget.test.js tests/contextContinuityObserver.test.js 。
