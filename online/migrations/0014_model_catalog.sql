-- One sanitized OpenRouter directory per deployment. No credentials, prompts or user data.
CREATE TABLE model_catalog (
  id INTEGER PRIMARY KEY CHECK(id=1),
  scope TEXT NOT NULL,
  updated INTEGER NOT NULL,
  models TEXT NOT NULL
);
