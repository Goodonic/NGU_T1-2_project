FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3-venv poppler-utils \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt ./
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir -r requirements.txt
ENV PATH="/opt/venv/bin:$PATH"
COPY package.json ./
RUN npm install --omit=dev
COPY server.js config.js recovery.js extract.py solve_vega.py ./
COPY public ./public
COPY tests ./tests
COPY examples/dogovor-uslug.docx examples/dogovor-postavki.pdf ./examples/
USER node
CMD ["npm", "start"]
