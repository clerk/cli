---
"clerk": minor
---

Add `--password-hashes <path>` to `clerk migrate export workos`. It takes the password hash CSV that WorkOS support sends and adds each hash to the user with the same email, so imported users keep their WorkOS passwords. The `workos` source picks the hasher for each user from the hash prefix: supported bcrypt, Argon2, and PBKDF2 variants carry over. Users with other formats, such as `$bcrypt-ssha$`, `$scrypt$`, or `$argon2d$`, lose their WorkOS password. `clerk migrate import` also reads a CSV that starts with a BOM and a quoted header. Before, the first column kept its quotes, so `email` didn't match. It also rejects a CSV whose header row repeats a column. Before, the last one won.
