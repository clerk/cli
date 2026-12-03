---
"clerk": minor
---

Add `--password-hashes <path>` to `clerk migrate export workos`. It takes the password hash CSV that WorkOS support sends and adds each hash to the user with the same email, so imported users keep their WorkOS passwords. The `workos` source picks the hasher for each user from the hash prefix: supported bcrypt, Argon2, and PBKDF2 variants carry over. Users with other formats, such as `$bcrypt-ssha$`, `$scrypt$`, or `$argon2d$`, reset their password.
