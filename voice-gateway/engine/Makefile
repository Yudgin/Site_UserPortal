# Збірка sip-engine: pjproject 2.17 (статичні бібліотеки), C++17.
#   macOS arm64 — pjproject з Homebrew, clang++; pkg-config немає, тож прапорці переписані з
#     $(PJ)/lib/pkgconfig/libpjproject.pc (Libs + Libs.private).
#   Linux (VPS) — pjproject 2.17 зібраний з вихідних у /opt/pjproject-2.17 (voice-gateway/deploy/install.sh),
#     g++, прапорці — з pkg-config libpjproject (--static: разом із Libs.private).

UNAME := $(shell uname -s)

CXXFLAGS ?= -O2 -g
CXXFLAGS += -std=c++17 -Wall -Wextra -Wno-unused-parameter

ifeq ($(UNAME),Linux)

PJ       ?= /opt/pjproject-2.17
CXX      := g++
PJ_PC    := PKG_CONFIG_PATH=$(PJ)/lib/pkgconfig pkg-config
CPPFLAGS += $(shell $(PJ_PC) --cflags libpjproject)
PJ_LIBS  := $(shell $(PJ_PC) --libs --static libpjproject)
SYS_LIBS := -lpthread -lm

else

PJ   ?= /opt/homebrew/Cellar/pjproject/2.17
SSL  ?= /opt/homebrew/opt/openssl@4
T    := aarch64-apple-darwin25.6.0

CXX      := clang++
CPPFLAGS += -isystem $(PJ)/include -DPJ_AUTOCONF=1 -DPJ_IS_BIG_ENDIAN=0 -DPJ_IS_LITTLE_ENDIAN=1

PJ_LIBS := -L$(PJ)/lib \
  -lpjsua2-$(T) -lpjsua-$(T) -lpjsip-ua-$(T) -lpjsip-simple-$(T) -lpjsip-$(T) \
  -lpjmedia-codec-$(T) -lpjmedia-videodev-$(T) -lpjmedia-audiodev-$(T) -lpjmedia-$(T) \
  -lpjnath-$(T) -lpjlib-util-$(T) -lpj-$(T) \
  -lsrtp-$(T) -lresample-$(T) -lgsmcodec-$(T) -lspeex-$(T) -lilbccodec-$(T) \
  -lg7221codec-$(T) -lyuv-$(T) -lwebrtc-$(T)

SYS_LIBS := -L$(SSL)/lib -lssl -lcrypto -lm -lpthread \
  -framework CoreAudio -framework CoreServices -framework AudioUnit -framework AudioToolbox \
  -framework Foundation -framework AppKit -framework AVFoundation -framework CoreGraphics \
  -framework QuartzCore -framework CoreVideo -framework CoreMedia -framework Metal \
  -framework MetalKit -framework VideoToolbox

endif

# sip-engine-next — та сама збірка під іншим ім'ям: новий рушій можна зібрати й перевірити, поки шлюз працює
# зі старим sip-engine (його файл під живим процесом не перезаписуємо); шлюз бере його з VG_ENGINE_PATH / --engine.
# sip-engine-ai — те саме з потоком звуку до мозку (audio_start / audio_stop, ШІ-співрозмовник): окремий файл, бо
# sip-engine-next зараз під живим шлюзом.
sip-engine sip-engine-next sip-engine-ai: engine.cpp Makefile
	$(CXX) $(CPPFLAGS) $(CXXFLAGS) -o $@ engine.cpp $(PJ_LIBS) $(SYS_LIBS)

clean:
	rm -f sip-engine sip-engine-next sip-engine-ai
	rm -rf sip-engine.dSYM sip-engine-next.dSYM sip-engine-ai.dSYM

.PHONY: clean
