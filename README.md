# 안주 룰렛 배포 및 AI 설정

안주 추천은 OpenAI Responses API의 웹 검색 도구를 호출하는 서버리스 API(`/api/recommend`)를 사용합니다. API 키는 브라우저 코드에 저장하지 않습니다.

## 배포

GitHub Pages는 서버리스 API를 실행할 수 없으므로, 이 저장소를 Vercel 프로젝트로 배포해야 합니다.

1. Vercel에서 GitHub 저장소를 가져옵니다.
2. 프로젝트의 **Settings → Environment Variables**에 `OPENAI_API_KEY`를 추가합니다.
3. 필요하면 `OPENAI_MODEL`을 지정합니다. 기본값은 웹 검색을 지원하는 `gpt-6.2-astra`입니다.
4. 배포가 완료되면 사이트에서 술을 선택하고 **안주 룰렛 돌리기!**를 눌러 테스트합니다.

AI 검색은 OpenAI API 사용량 및 비용이 발생할 수 있습니다. 키를 `index.html`에 입력하거나 저장소에 커밋하지 마세요. API에는 기본 요청 제한이 포함되어 있으며, 공개 서비스로 운영할 때는 호스팅 플랫폼의 추가 사용량 제한도 설정하세요.
