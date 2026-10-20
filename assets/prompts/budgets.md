# Token floors, in the same estimator the optimizer prices with.
#
# Each line is the size of one arness-authored unit as the provider receives it:
# a tool unit is its whole spec (name + description + parameters), a prompt unit
# is its file. The budget test fails when a unit grows past its line, so a
# saving cannot silently regress. Adding a tool means adding a line here — an
# unlisted unit is measured but unbudgeted, and the test says so.
review: 247
system: 88
tool:bash: 107
tool:edit: 128
tool:find: 83
tool:grep: 123
tool:ls: 68
tool:lsp_definition: 86
tool:lsp_diagnostics: 82
tool:lsp_diagnostics_all: 76
tool:lsp_hover: 85
tool:memory_add: 144
tool:memory_list: 90
tool:memory_remove: 95
tool:memory_replace: 121
tool:prompt_audit: 85
tool:read: 95
tool:task: 144
tool:todo_add: 163
tool:todo_clear: 41
tool:todo_delete: 59
tool:todo_get: 54
tool:todo_list: 66
tool:todo_update: 173
tool:web_fetch: 100
tool:web_search: 106
tool:write: 84
