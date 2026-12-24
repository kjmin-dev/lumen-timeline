---
title: 사이트 호스팅
description: Lumen Timeline 문서 빌드·검증 및 Cloudflare Workers(lumen-timeline.studiocyf.app)·자체 도메인 배포.
---

`apps/docs`의 [Astro Starlight](https://starlight.astro.build) 사이트. Cloudflare Workers 정적 에셋으로 배포합니다.

| 사이트    | 주소                                   | 소스        | 워크플로                     |
| --------- | -------------------------------------- | ----------- | ---------------------------- |
| 공식 문서 | `https://lumen-timeline.studiocyf.app` | `apps/docs` | `.github/workflows/docs.yml` |

## 빌드

```sh
npm run build            # @lumen-timeline/* 워크스페이스 패키지 빌드
npm run docs:dev         # http://localhost:4321
npm run docs:build       # apps/docs/dist 생성
npm run check:docs       # 빌드, 타입 검사, 단위·브라우저 테스트 실행
```

`astro dev`/`astro build` 전에 `apps/docs/scripts/generate.ts`가 원본 문서(`docs/*.md`, `ROADMAP.md`), 패키지 선언(`packages/*/api/index.d.ts`), 벤치마크 기록(`docs/measurements/*.json`)으로 페이지를 생성합니다.

빌드 시 `/llms.txt`, `/llms-full.txt`, `/llms-small.txt`와 영문 페이지 마크다운 사본(예: `/guides/editing.md`, `/index.md`)을 출력합니다.

## Cloudflare Workers 배포

`apps/docs/wrangler.jsonc`는 `apps/docs/dist`를 정적 에셋으로 배포합니다. Worker 스크립트 없이 일일 호출 한도를 쓰지 않습니다.

로컬 배포:

```sh
npm run build && npm run check:docs
npm ci --prefix tools/deploy --ignore-scripts
npm run deploy:docs
```

자동 배포(`.github/workflows/docs.yml`) 설정(완료 전까지 비활성):

1. Cloudflare API 토큰 발급. 최소 권한: 계정 **Workers Scripts: Edit**, `studiocyf.app` 존 **Workers Routes: Edit**.
2. GitHub `cloudflare` 환경 생성(`main` 브랜치 제한). 환경 시크릿 `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` 등록.
3. 저장소 변수 `DOCS_SITE`를 `https://lumen-timeline.studiocyf.app`으로 설정(canonical·사이트맵·`llms.txt`용).
4. **Docs** 워크플로를 `workflow_dispatch`로 수동 실행.
5. `main` 푸시 자동 배포 시 저장소 변수 `DOCS_DEPLOY`를 `true`로 설정.

### 토큰 보호 구조

- PR에서는 실행되지 않으며 포크 PR에 시크릿을 전달하지 않습니다.
- `build`(시크릿 없음)와 `deploy` 잡 분리. `deploy`는 `tools/deploy/package-lock.json`에 체크섬이 고정된 Wrangler만 `--ignore-scripts`, `cache: false`로 설치해 `docs-site` 아티팩트만 배포합니다.
- 모든 GitHub Action은 커밋 SHA 고정. `.github/dependabot.yml`이 14일 쿨다운 후 월 1회 갱신합니다.
- `apps/docs/wrangler.jsonc`에서 `account_id` 제외. `.wrangler/`, `.dev.vars` 커밋 금지(`.gitignore` 포함).

## 자체 도메인 또는 GitHub Pages

- 포크 도메인: `apps/docs/wrangler.jsonc`의 `routes[0].pattern`과 `DOCS_SITE` 변경. `workers.dev` 사용 시 `routes` 삭제 후 `"workers_dev": true`.
- GitHub Pages: `DOCS_SITE=https://<your-host> npm run docs:build` 산출물(`apps/docs/dist`)을 `actions/upload-pages-artifact` + `actions/deploy-pages`로 배포. `apps/docs/public/_headers`는 무시됩니다.
