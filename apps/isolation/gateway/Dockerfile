# Test only: the isolation suite's gateway. Built FROM the real gateway image, so the code under
# test is the gateway's own; only the entry point and the fake Anthropic API are added. Never
# published, never deployed.
ARG GATEWAY_IMAGE=ac-gateway:dev
FROM ${GATEWAY_IMAGE}
COPY --chown=root:root fake-anthropic.mjs main.mjs /app/isolation/
# The control socket's folder: the anonymous volume mounted there starts with this owner.
USER root
RUN mkdir -p /run/ac-gateway && chown node:node /run/ac-gateway
USER node
CMD ["node", "/app/isolation/main.mjs"]
