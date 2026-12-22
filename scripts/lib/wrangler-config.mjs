export function replaceJsoncDatabaseId(text, databaseId) {
  if (typeof databaseId !== "string" || !databaseId.trim()) throw new Error("Invalid database_id");
  const pattern = /("database_id"\s*:\s*)"[^"]*"/;
  if (pattern.test(text)) return text.replace(pattern, `$1${JSON.stringify(databaseId)}`);
  const d1Pattern = /("d1_databases"\s*:\s*\[\s*\{)/;
  if (!d1Pattern.test(text)) throw new Error("Could not find d1_databases configuration");
  return text.replace(d1Pattern, `$1\n      "database_id": ${JSON.stringify(databaseId)},`);
}
