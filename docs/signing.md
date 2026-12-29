# Signatures

## The catalog

The app trusts a download only through the signed catalog. The signature
protects the catalog, and the catalog has the SHA-256 of each file
([catalog.md](catalog.md)). The app refuses a catalog without a valid signature.

The signatures are post-quantum SLH-DSA signatures in the format of
[minisign](https://jedisct1.github.io/minisign/) 2. There are two keys, and the
app has both public keys built in (`companion/catalog/src/keys.rs`):

| Key | Key ID | Public key |
|---|---|---|
| Online | `781C11F5FF367EC5` | `U0zFfjb/9REceMCUqKn+Nv7IRG4Ja0FW4iD/hnNFNxBaSwLs6tYCchen` |
| Backup | `A2121FDAF2CDBED6` | `U0zWvs3y2h8SogDg8FQTKNSf43/yx+Ca2eCQFF6BIWrdkQZxzjPrdI4C` |

- **Online key.** The daily job signs the catalogs with it. The secret key is a
  GitHub Actions secret, and only jobs on the branch `main` of
  `webstackapp/webstack-binaries` can read it.
- **Backup key.** The secret key is offline. It is used only to replace the
  online key.

To check a catalog by hand, use minisign 2 or later:

```sh
url=https://catalog.webstackapp.dev
curl -L -O $url/catalog-linux-x64.json -O $url/catalog-linux-x64.json.minisig2
minisign -V -P U0zFfjb/9REceMCUqKn+Nv7IRG4Ja0FW4iD/hnNFNxBaSwLs6tYCchen \
  -m catalog-linux-x64.json
```

### Replacement of a key

The keys have no planned rotation. A key changes only after one of these events:

| Event | What occurs |
|---|---|
| The online key leaked, or possibly leaked | A new online key is made. A catalog with the signature of the backup key revokes the old key: `revoked_keys` has its ID. The app stores this ID and refuses the old key from then on. A new version of the app has the new key. |
| The online key is lost | The same, but without a revocation. Until the new version, the backup key signs the catalog. |
| The backup key leaked | A catalog with the signature of the online key revokes it. A new version of the app has a new backup key. |
| The backup key is lost | A new version of the app has a new backup key. |

## The installers

The installers have no paid signature:

- **macOS:** ad hoc signature. The first start needs **System Settings > Privacy
  & Security > Open Anyway**.
- **Windows:** no signature. [windows-install.md](windows-install.md) tells what
  Windows shows.
- **Linux:** the packages need no signature.
