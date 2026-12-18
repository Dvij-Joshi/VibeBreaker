FROM mcr.microsoft.com/playwright:v1.56.1-noble
WORKDIR /app
RUN npm install --omit=dev playwright@1.56.1 lighthouse
COPY targets/reference-ecommerce/server.mjs ./fixture.mjs
COPY browser-check/runner.mjs ./
COPY aethermart-qa/app/server.mjs aethermart-qa/app/seed.mjs ./qa/
COPY aethermart-qa/app/public/inspection-demo.html ./qa/public/
USER pwuser
CMD ["node", "runner.mjs"]
