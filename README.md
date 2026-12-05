# CSE Undergrad GP Manage v2

소프트웨어융합대학 학부 졸업작품/논문 관리 시스템

## 시스템 구성

- **졸업작품시스템 (work)** - 연구논문/작품 단계별 진행 관리
- **일정관리시스템 (schedule)** - 캘린더 기반 일정/게시판 관리
- **생활지도시스템 (guidance)** - 생활지도교수 배정 및 상담 관리

각 시스템별 **관리자(admin)**, **교수(prof)**, **학생(student)** 역할을 지원합니다.

## 기술 스택

| 항목            | 기술                                             |
| --------------- | ------------------------------------------------ |
| Runtime         | Node.js 22 LTS                                   |
| Framework       | Express 4.x                                      |
| ORM             | Sequelize 6 + mysql2                             |
| Template        | EJS 4                                            |
| CSS             | LESS                                             |
| File Storage    | MinIO                                            |
| Session Store   | MySQL (express-mysql-session)                    |
| Package Manager | pnpm                                             |
| Test            | Jest                                             |
| Lint            | ESLint 9 + Prettier                              |
| Git Hooks       | Husky + lint-staged                              |
| CI/CD           | GitHub Actions → Docker → Kubernetes (Kustomize) |

## 시작하기

### 사전 요구사항

- Node.js >= 22
- pnpm
- MySQL 데이터베이스
- MinIO (파일 스토리지)

### 설치

```bash
pnpm install
```

### 환경변수 설정

`.env` 파일을 프로젝트 루트에 생성:

```env
# Database
DB_HOST=127.0.0.1
DB_PORT=3306
DB_USERNAME=
DB_PASSWORD=
DB_DATABASE=
DB_DIALECT=mysql
DB_TIMEZONE=+09:00
DB_LOGGING=true
DB_CONNECT_TIMEOUT=60000

# Session
SESSION_SECRET=replace-with-a-long-random-string

# MinIO
MINIO_ENDPOINT=127.0.0.1:9000
MINIO_ACCESS_KEY=
MINIO_SECRET_KEY=
MINIO_BUCKET=cssys-files
# 선택: 포트(미지정 시 https=443, http=80), SSL 여부(미지정 시 엔드포인트 스킴으로 판단), 리전(기본 us-east-1)
MINIO_PORT=
MINIO_USE_SSL=
MINIO_REGION=

# App
PORT=8091
CSSYS_UPLOAD_PATH=
CSSYS_PERMIT_STUDENT_COUNT=8
CSSYS_PERMIT_STUDENT_COUNT_SEMICON=7
```

### 개발 서버 실행

```bash
# CSS 빌드
pnpm run build:css

# 개발 서버 (nodemon 자동 재시작)
pnpm run dev

# CSS 변경 감시 (별도 터미널)
pnpm run watch:css
```

서버 시작 후 [`http://localhost:8091/cssys`](http://localhost:8091/cssys) 에 접속

### 프로덕션 실행

```bash
pnpm start
```

### CSSYS Work 자료 복구 운영

- 서버 시작 시 기존 Sequelize `sync()`가 `cssys_work_recovery_log` 테이블을 준비할 수 있는지 확인합니다. 기존 테이블은 변경하지 않습니다.
- 운영자가 `cssys_work_system`의 ID 20 (`자료 재업로드`, `reupload: NULL`)을 직접 관리합니다. 행이 없으면 학생 기능은 비활성화됩니다. 대상 기준은 `DB_TIMEZONE`으로 해석한 ID 20의 `createdAt` 연도 1월 1일입니다. 일정만 변경하거나 종료한 뒤에도 현황을 조회하려면 행과 `createdAt`을 유지합니다.
- 활성화 전 테스트 버킷에서 `HeadObject`, 버킷 조회, `If-None-Match: *` 조건부 `PutObject` 및 사용자 메타데이터 보존을 확인합니다. AWS S3에서 없는 키의 404 응답에는 버킷의 `s3:ListBucket` 권한이 필요합니다. 동시 업로드에서 한 건만 성공하는지 확인한 뒤 엽니다.
- 신규 재업로드 POST API만 3분 Timeout을 사용하고 기존 API는 30초를 유지합니다. 업로드 제한은 기존 100 MiB입니다. 운영 프록시/Ingress와 HTTP 서버의 수신 제한도 별도로 확인합니다. Timeout은 multipart 수신 및 S3 요청을 취소합니다. PUT 시작 후 결과를 확정하지 못하면 실패로 단정하지 않고 HTTP 202와 상태 재조회 메시지를 반환합니다. PUT 응답이 유실되어도 이번 복구 ID와 크기가 확인되면 로그를 기록합니다.
- 관리자 전체 현황의 Object 조회는 최대 16개씩 수행하며, 동일 키의 진행 중 조회를 공유합니다. 프로세스별 최대 10,000개의 결과를 15초간 캐시하고 재업로드 시 해당 키를 무효화합니다. 상세/학생 화면은 완료된 캐시를 사용하지 않습니다. 10초 내 확인하지 못한 파일은 `조회 오류`로 남기고 백그라운드 조회를 계속합니다. 미확인·권한 오류를 유실이나 복구 완료로 집계하지 않습니다.
- 현재 상태와 과거 재업로드 일시는 별개입니다. Object가 다시 유실되거나 일반 제출로 교체되어도 학생·자료 종류에 기록된 최근 재업로드 일시를 표시합니다. 크기가 다른 Object는 `크기 불일치`로 표시하며 재업로드를 허용하지 않습니다. 크기가 같다는 사실만으로 내용의 무결성을 보증하지는 않습니다.
- S3에는 복구됐으나 DB 로그 기록에 실패하면 서버 로그에 파일 ID와 복구 ID가 남습니다. 이후 현황 조회 시 메타데이터의 복구 ID·일시·IP를 이용해 누락된 로그를 보완하며 Object는 삭제하지 않습니다. 이전 버전 메타데이터에는 일시/IP가 없으므로 Object 수정 시각과 빈 IP를 사용합니다. 로그 보완 전에 메타데이터까지 유실되면 자동 복원할 수 없으므로 해당 오류는 운영 로그와 대조합니다. 운영 스토리지의 호환성은 격리된 동종 스토리지에서 별도로 검증해야 합니다.

## 스크립트

| 명령어                   | 설명                          |
| ------------------------ | ----------------------------- |
| `pnpm start`             | 프로덕션 서버 시작            |
| `pnpm run dev`           | 개발 서버 시작 (nodemon)      |
| `pnpm run build:css`     | LESS → CSS 컴파일             |
| `pnpm run watch:css`     | LESS 변경 감시 & 자동 컴파일  |
| `pnpm test`              | Jest 테스트 실행              |
| `pnpm run test:coverage` | Jest 테스트 + 커버리지 리포트 |
| `pnpm run lint`          | ESLint 검사                   |
| `pnpm run lint:fix`      | ESLint 자동 수정              |
| `pnpm run format`        | Prettier 포맷팅               |
| `pnpm run format:check`  | Prettier 포맷 검사            |

## 프로젝트 구조

```
├── bin/www                  # 서버 엔트리포인트
├── app.js                   # Express 앱 설정
├── config/index.js          # 환경변수 기반 설정
├── lib/minio_storage.js     # MinIO 파일 스토리지 유틸
├── models/
│   ├── cs/                  # CS 공통 모델
│   ├── cssys/               # CSSYS 공통 모델 (Board, User, etc.)
│   ├── cssys_work/          # 졸업작품 모델
│   ├── cssys_guidance/      # 생활지도 모델
│   └── cssys_schedule/      # 일정관리 모델
├── routes/
│   ├── cssys/index.js       # 로그인, 게시판 CRUD
│   ├── cssys_work/          # 졸업작품 라우트 (admin/prof/student)
│   ├── cssys_guidance/      # 생활지도 라우트
│   └── cssys_schedule/      # 일정관리 라우트
├── views/                   # EJS 템플릿
│   ├── partials/            # 공통 레이아웃 (head, navbar, foot 등)
│   └── cssys/               # 서브시스템별 뷰
├── public/                  # 정적 파일 (CSS, JS, 이미지)
├── __tests__/               # Jest 테스트
├── .github/workflows/       # CI/CD 파이프라인
├── .husky/                  # Git hook (pre-commit)
├── eslint.config.mjs        # ESLint 설정
├── .prettierrc              # Prettier 설정
└── Dockerfile               # Docker 빌드
```

## Git Hooks

Husky + lint-staged로 커밋 시 자동으로 ESLint와 Prettier가 실행됩니다.

- **pre-commit**: 스테이징된 `.js` 파일에 `eslint --fix`와 `prettier --write` 적용

## Docker

```bash
docker build -t cse-undergrad-gp-manage .
docker run -p 8091:8091 --env-file .env cse-undergrad-gp-manage
```

### 강제 비밀번호 변경 배포

이 기능을 처음 배포할 때는 운영 DB를 백업하고, 새 버전이 시작되기 전에 CSE 데이터베이스에 [마이그레이션](migrations/001-add-password-valid.sql)을 한 번 적용합니다. 현재 `main` 머지가 운영 배포를 시작하므로 운영에서는 **머지 전에** 적용합니다.

기존 계정은 변경 대상이 됩니다. 새로 등록한 계정은 초기 비밀번호가 기준을 충족하면 바로 이용할 수 있고, 관리자가 기존 계정의 비밀번호를 재설정하면 해당 계정은 다음 로그인에서 비밀번호를 변경해야 합니다.

## CI/CD

`main` 브랜치에 푸시하면 자동으로:

1. **Test** - Node 22에서 의존성 설치 & 테스트 실행
2. **Build** - Docker 이미지 빌드 & Docker Hub 푸시
3. **Deploy** - Kustomize로 Config Repo 이미지 태그 업데이트

---

Copyright (c) 성균관대학교 시스템컨설턴트그룹
