# MCP Conformance Summary

| Protocol | Suite exit |
|---|---:|
| 2026-07-28 | 1 |
| 2025-11-25 | 1 |

Passed: 15
Failed: 58
Unexpected: 6

## Unexpected failures

| Scenario | Class | Evidence |
|---|---|---|
| dns-rebinding-protection | unexpected | Expected HTTP 2xx for valid localhost Host/Origin headers, got 429 |
| json-schema-2020-12 | unexpected | Tool 'json_schema_2020_12_tool' not found. Available tools: fetch, lark_api_describe, lark_api_read, lark_api_search, lark_api_write, lark_base_delete_records, lark_base_get_schema, lark_base_search_records, lark_base_upsert_records, lark_calendar_create_event, lark_calendar_delete_event, lark_calendar_freebusy, lark_calendar_list_events, lark_calendar_update_event, lark_contact_get_user, lark_contact_search, lark_doc_create, lark_doc_update, lark_drive_list, lark_im_list_chats, lark_im_list_messages, lark_im_search_messages, lark_im_send_message, lark_me, lark_sheet_read, lark_sheet_write, lark_task_create, lark_task_list, lark_task_update, lark_wiki_list, search |
| tools-call-error | unexpected | Failed: Unknown tool: test_error_handling |
| http-custom-header-server-validation | unexpected | Not testable: server exposes no tool with x-mcp-header annotations, so none of the custom-header validation requirements could be exercised; Not testable: server exposes no tool with x-mcp-header annotations; Not testable: server exposes no tool with x-mcp-header annotations; Not testable: server exposes no tool with x-mcp-header annotations; Not testable: server exposes no tool with x-mcp-header annotations |
| json-schema-2020-12 | unexpected | Tool 'json_schema_2020_12_tool' not found. Available tools: fetch, lark_api_describe, lark_api_read, lark_api_search, lark_api_write, lark_base_delete_records, lark_base_get_schema, lark_base_search_records, lark_base_upsert_records, lark_calendar_create_event, lark_calendar_delete_event, lark_calendar_freebusy, lark_calendar_list_events, lark_calendar_update_event, lark_contact_get_user, lark_contact_search, lark_doc_create, lark_doc_update, lark_drive_list, lark_im_list_chats, lark_im_list_messages, lark_im_search_messages, lark_im_send_message, lark_me, lark_sheet_read, lark_sheet_write, lark_task_create, lark_task_list, lark_task_update, lark_wiki_list, search |
| tools-call-error | unexpected | Failed: Unknown tool: test_error_handling |
