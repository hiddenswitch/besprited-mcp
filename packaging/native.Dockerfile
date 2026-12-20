FROM ubuntu:26.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates cmake g++ git ninja-build pkg-config libfreetype-dev libgif-dev libjpeg-dev \
    libpixman-1-dev libpng-dev libsdl3-dev libsdl3-image-dev libtinyxml2-dev libwebp-dev \
    zlib1g-dev libarchive-dev libssl-dev libx11-dev libxcursor-dev libxi-dev python3
