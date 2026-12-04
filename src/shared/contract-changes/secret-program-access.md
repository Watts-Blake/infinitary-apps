Each secret in the Secrets view may carry the new optional `access`, how a program's use of it is approved: `current`, `ask` or `any`; a history item may carry the optional `anyProgram: true` for a run that Program access allowed.
A Secrets question's `about` may name `access` and a secret's reference.
The new Secrets action `set-access` asks to change one secret's Program access, bound to the secret's record revision, and is answered only to the first mate's own window.
A view without this change reads the Secrets view without the new fields and never sends the action; a home without it shows no Program access.
