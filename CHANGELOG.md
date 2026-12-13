## [1.0.3](https://github.com/CoCreateJS/udp/compare/v1.0.2...v1.0.3) (2026-12-13)


### Bug Fixes

* initialize UDP proxy configuration independently ([0725d72](https://github.com/CoCreateJS/udp/commit/0725d729bd5fc144e8c652779732fb993855c8b1))

## [1.0.2](https://github.com/CoCreateJS/udp/compare/v1.0.1...v1.0.2) (2026-12-10)


### Bug Fixes

* update CoCreate dependency ranges ([439fa7c](https://github.com/CoCreateJS/udp/commit/439fa7caebf25653c205c396d999eb6597603118))

## [1.0.1](https://github.com/CoCreateJS/udp/compare/v1.0.0...v1.0.1) (2026-12-10)


### Bug Fixes

* preserve UDP request payloads ([98b3712](https://github.com/CoCreateJS/udp/commit/98b371259b844599fc224a58e16fb4eb49fb2184))
* update dependencies and release automation ([21ae384](https://github.com/CoCreateJS/udp/commit/21ae38437a8cfb583e9ad30d3d07a66e6039787b))

# 1.0.0 (2026-12-06)


### Features

* initialize CoCreate UDP transport ([a854d56](https://github.com/CoCreateJS/udp/commit/a854d562149765c11dd69b478589e508637730bd))

# Changelog

All notable changes to this project will be documented in this file.

## 1.0.0

- Extract native UDP sockets from DNS into an independent CoCreate transport module.
- Add port keyed socket registration, configuration driven initialization, lifecycle cleanup, and generic datagram proxying.
