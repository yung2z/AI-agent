FROM node:22.23.4-bookworm-slim
WORKDIR /opt/worker
COPY setup.mjs stage.mjs ./
RUN node setup.mjs && tar -xzf /tmp/railpack.tar.gz -C /usr/local/bin railpack && rm /tmp/railpack.tar.gz && chmod 755 /usr/local/bin/mise
RUN printf 'registry=https://registry.npmjs.org/\nignore-scripts=true\naudit=false\nfund=false\n' > /opt/worker/npmrc
USER 1000:1000
ENV HOME=/work/home NPM_CONFIG_USERCONFIG=/opt/worker/npmrc NPM_CONFIG_GLOBALCONFIG=/dev/null NPM_CONFIG_CACHE=/work/cache MISE_PARANOID=1 MISE_GLOBAL_CONFIG_FILE=/dev/null MISE_SYSTEM_CONFIG_DIR=/nonexistent
WORKDIR /work
ENTRYPOINT ["node", "/opt/worker/stage.mjs"]
CMD ["wait"]
