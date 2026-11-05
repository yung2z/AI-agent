# GigaChat trust bundle

Public CA certificates, not private keys. Used only by the GigaChat HTTPS client,
alongside Node's standard roots. They are not installed in the operating system
or used by the Cloud.ru client.

Downloaded over verified HTTPS on 2026-11-05:

- https://gu-st.ru/content/lending/russian_trusted_root_ca_pem.crt
- https://gu-st.ru/content/lending/russian_trusted_sub_ca_pem.crt

Provider instructions: https://developers.sber.ru/docs/ru/gigachat/certificates

The PEM bundle is versioned so a new CA is not automatically trusted at runtime.
Review replacement certificates before updating it. `GIGACHAT_CA_BUNDLE_FILE`
can point to an operator-maintained PEM bundle. TLS verification remains required.
