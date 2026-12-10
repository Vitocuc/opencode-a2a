Throwaway certificates for the A2A TLS tests. They protect nothing.

- `ca.pem`: a test CA. Its key was deleted after signing.
- `server.*`: signed by the test CA for `localhost`, `127.0.0.1` and `::1`.
- `wrong-host.*`: signed by the test CA for `other.invalid` only.
- `client.*`: a client certificate signed by the test CA.
- `rogue-client.*`: a client certificate signed by another CA, whose key was also deleted.

All are EC P-256 and valid for 100 years. Git doesn't keep file modes, so tests copy a key to a temporary directory and `chmod 600` it before using it as a client key.
