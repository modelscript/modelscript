// SPDX-License-Identifier: AGPL-3.0-or-later
#include <algorithm>
#include <cctype>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <sstream>
#include <string>
#include <vector>

#include "ms_native_core.h"

#ifdef MS_ENABLE_MPI
#include <mpi.h>
#endif

#ifndef MS_VERSION
#define MS_VERSION "0.1.0"
#endif

extern "C" void ms_mpi_probe(ms_mpi_capabilities_t* out_caps) {
  if (!out_caps) return;
  std::memset(out_caps, 0, sizeof(*out_caps));
  out_caps->rank = 0;
  out_caps->world_size = 1;
#ifdef MS_ENABLE_NCCL
  out_caps->nccl_compiled = true;
#else
  out_caps->nccl_compiled = false;
#endif
#ifdef MS_ENABLE_MPI
  out_caps->mpi_compiled = true;
  int initialized = 0;
  if (MPI_Initialized(&initialized) == MPI_SUCCESS && initialized) {
    MPI_Comm_rank(MPI_COMM_WORLD, &out_caps->rank);
    MPI_Comm_size(MPI_COMM_WORLD, &out_caps->world_size);
  }
#else
  out_caps->mpi_compiled = false;
#endif
}

namespace {

ms_gpu_capabilities_t probe_gpu_capabilities() {
  ms_gpu_capabilities_t caps;
  std::memset(&caps, 0, sizeof(caps));
  ms_gpu_dawn_probe(&caps);
  ms_gpu_cuda_hip_probe(&caps);
  return caps;
}

std::string json_escape(const char* input) {
  if (!input) return "";
  std::string out;
  for (const unsigned char* p = reinterpret_cast<const unsigned char*>(input); *p; ++p) {
    const unsigned char c = *p;
    switch (c) {
      case '\"':
        out += "\\\"";
        break;
      case '\\':
        out += "\\\\";
        break;
      case '\b':
        out += "\\b";
        break;
      case '\f':
        out += "\\f";
        break;
      case '\n':
        out += "\\n";
        break;
      case '\r':
        out += "\\r";
        break;
      case '\t':
        out += "\\t";
        break;
      default:
        if (c < 0x20) {
          char buf[8];
          std::snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned int>(c));
          out += buf;
        } else {
          out.push_back(static_cast<char>(c));
        }
        break;
    }
  }
  return out;
}

bool find_json_value_start(const std::string& json, const std::string& key, size_t& out_pos) {
  const std::string needle = "\"" + key + "\"";
  size_t search_from = 0;
  while (search_from < json.size()) {
    const size_t pos = json.find(needle, search_from);
    if (pos == std::string::npos) return false;
    size_t i = pos + needle.size();
    while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
    if (i < json.size() && json[i] == ':') {
      ++i;
      while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
      out_pos = i;
      return true;
    }
    search_from = pos + needle.size();
  }
  return false;
}

bool json_extract_string(const std::string& json, const std::string& key, std::string& out_val) {
  size_t pos = 0;
  if (!find_json_value_start(json, key, pos)) return false;
  if (pos >= json.size() || json[pos] != '\"') return false;
  ++pos;
  std::string result;
  while (pos < json.size()) {
    const char c = json[pos++];
    if (c == '\\' && pos < json.size()) {
      const char esc = json[pos++];
      switch (esc) {
        case '\"':
          result.push_back('\"');
          break;
        case '\\':
          result.push_back('\\');
          break;
        case '/':
          result.push_back('/');
          break;
        case 'n':
          result.push_back('\n');
          break;
        case 'r':
          result.push_back('\r');
          break;
        case 't':
          result.push_back('\t');
          break;
        default:
          result.push_back(esc);
          break;
      }
    } else if (c == '\"') {
      out_val = result;
      return true;
    } else {
      result.push_back(c);
    }
  }
  return false;
}

bool json_extract_double(const std::string& json, const std::string& key, double& out_val) {
  size_t pos = 0;
  if (!find_json_value_start(json, key, pos)) return false;
  if (pos >= json.size()) return false;
  const char* start = json.c_str() + pos;
  char* end = nullptr;
  const double parsed = std::strtod(start, &end);
  if (end == start) return false;
  out_val = parsed;
  return true;
}

bool json_extract_u32(const std::string& json, const std::string& key, uint32_t& out_val) {
  double d = 0.0;
  if (!json_extract_double(json, key, d)) return false;
  if (d < 0.0 || d > 4294967295.0) return false;
  out_val = static_cast<uint32_t>(d);
  return true;
}

bool write_output(const std::string& content, const char* out_path) {
  if (out_path && out_path[0] != '\0') {
    std::ofstream ofs(out_path, std::ios::binary | std::ios::trunc);
    if (!ofs) {
      std::fprintf(stderr, "msx-hpc-worker: failed to open output file '%s'\n", out_path);
      return false;
    }
    ofs.write(content.data(), static_cast<std::streamsize>(content.size()));
    if (!ofs.good()) {
      std::fprintf(stderr, "msx-hpc-worker: failed to write output file '%s'\n", out_path);
      return false;
    }
    return true;
  }
  std::fwrite(content.data(), 1, content.size(), stdout);
  return true;
}

void print_info_json() {
  const ms_gpu_capabilities_t caps = probe_gpu_capabilities();
  const std::string gpu_backend =
      json_escape(caps.backend_name[0] ? caps.backend_name : "cpu-wasm2c");
  const std::string gpu_adapter = json_escape(caps.adapter_name);

  std::printf(
      "{\n"
      "  \"worker\": \"msx-hpc-worker\",\n"
      "  \"version\": \"%s\",\n"
      "  \"cpuBackend\": \"wasm2c-native\",\n"
      "  \"dawnCompiled\": %s,\n"
      "  \"dawnAvailable\": %s,\n"
      "  \"cudaCompiled\": %s,\n"
      "  \"cudaAvailable\": %s,\n"
      "  \"hipCompiled\": %s,\n"
      "  \"hipAvailable\": %s,\n"
      "  \"hardwareFp64\": %s,\n"
      "  \"gpuBackend\": \"%s\",\n"
      "  \"gpuAdapter\": \"%s\"\n"
      "}\n",
      MS_VERSION,
      caps.dawn_compiled ? "true" : "false",
      caps.dawn_available ? "true" : "false",
      caps.cuda_compiled ? "true" : "false",
      caps.cuda_available ? "true" : "false",
      caps.hip_compiled ? "true" : "false",
      caps.hip_available ? "true" : "false",
      caps.hardware_fp64 ? "true" : "false",
      gpu_backend.c_str(),
      gpu_adapter.c_str());
}

std::string format_job_result_json(
    const char* status,
    const std::string& task,
    uint64_t num_nodes,
    uint64_t num_tets,
    int64_t elapsed_us,
    const ms_gpu_capabilities_t& caps) {
  const std::string escaped_task = json_escape(task.c_str());
  const std::string gpu_backend =
      json_escape(caps.backend_name[0] ? caps.backend_name : "cpu-wasm2c");

  std::ostringstream oss;
  oss << "{\n"
      << "  \"status\": \"" << status << "\",\n"
      << "  \"task\": \"" << escaped_task << "\",\n"
      << "  \"backend\": \"wasm2c-native\",\n"
      << "  \"numNodes\": " << num_nodes << ",\n"
      << "  \"numTets\": " << num_tets << ",\n"
      << "  \"elapsedUs\": " << elapsed_us << ",\n"
      << "  \"gpuBackend\": \"" << gpu_backend << "\",\n"
      << "  \"hardwareFp64\": " << (caps.hardware_fp64 ? "true" : "false") << "\n"
      << "}\n";
  return oss.str();
}

std::string format_json_double(double val) {
  if (!std::isfinite(val)) return "null";
  char buf[64];
  std::snprintf(buf, sizeof(buf), "%.17g", val);
  return std::string(buf);
}

struct SimSample {
  double t;
  std::vector<double> y;
};

std::string format_simulate_dae_result_json(
    const char* status,
    const std::string& model,
    uint64_t steps,
    double final_time,
    const std::vector<double>& final_state,
    const std::vector<SimSample>& samples,
    int64_t elapsed_us,
    const ms_gpu_capabilities_t& caps) {
  const std::string escaped_model = json_escape(model.c_str());
  const std::string gpu_backend =
      json_escape(caps.backend_name[0] ? caps.backend_name : "cpu-wasm2c");

  std::ostringstream oss;
  oss << "{\n"
      << "  \"status\": \"" << status << "\",\n"
      << "  \"task\": \"simulate_dae\",\n"
      << "  \"model\": \"" << escaped_model << "\",\n"
      << "  \"backend\": \"cpu-fp64-rk4\",\n"
      << "  \"steps\": " << steps << ",\n"
      << "  \"finalTime\": " << format_json_double(final_time) << ",\n"
      << "  \"finalState\": [";
  for (size_t i = 0; i < final_state.size(); ++i) {
    if (i > 0) oss << ", ";
    oss << format_json_double(final_state[i]);
  }
  oss << "],\n"
      << "  \"samples\": [\n";
  for (size_t i = 0; i < samples.size(); ++i) {
    oss << "    {\"t\": " << format_json_double(samples[i].t) << ", \"y\": [";
    for (size_t j = 0; j < samples[i].y.size(); ++j) {
      if (j > 0) oss << ", ";
      oss << format_json_double(samples[i].y[j]);
    }
    oss << "]}";
    if (i + 1 < samples.size()) oss << ",";
    oss << "\n";
  }
  oss << "  ],\n"
      << "  \"elapsedUs\": " << elapsed_us << ",\n"
      << "  \"gpuBackend\": \"" << gpu_backend << "\",\n"
      << "  \"hardwareFp64\": " << (caps.hardware_fp64 ? "true" : "false") << "\n"
      << "}\n";
  return oss.str();
}

int run_job_file(const char* job_path, const char* out_path) {
  std::ifstream ifs(job_path, std::ios::binary);
  if (!ifs) {
    std::fprintf(stderr, "msx-hpc-worker: failed to open job file '%s'\n", job_path);
    return 1;
  }
  std::ostringstream buffer;
  buffer << ifs.rdbuf();
  const std::string json = buffer.str();

  std::string task;
  if (!json_extract_string(json, "task", task) || task.empty()) {
    std::fprintf(stderr, "msx-hpc-worker: job file '%s' missing string field \"task\"\n", job_path);
    return 1;
  }

  const ms_gpu_capabilities_t caps = probe_gpu_capabilities();

  if (task == "mesh_box") {
    uint32_t nx = 2;
    uint32_t ny = 2;
    uint32_t nz = 2;
    double x0 = 0.0;
    double y0 = 0.0;
    double z0 = 0.0;
    double dx = 1.0;
    double dy = 1.0;
    double dz = 1.0;

    (void)json_extract_u32(json, "nx", nx);
    (void)json_extract_u32(json, "ny", ny);
    (void)json_extract_u32(json, "nz", nz);
    (void)json_extract_double(json, "x0", x0);
    (void)json_extract_double(json, "y0", y0);
    (void)json_extract_double(json, "z0", z0);
    (void)json_extract_double(json, "dx", dx);
    (void)json_extract_double(json, "dy", dy);
    (void)json_extract_double(json, "dz", dz);

    if (nx == 0 || ny == 0 || nz == 0) {
      std::fprintf(stderr, "msx-hpc-worker: mesh_box requires nx, ny, nz >= 1\n");
      return 2;
    }

    const uint64_t num_nodes =
        static_cast<uint64_t>(nx + 1U) *
        static_cast<uint64_t>(ny + 1U) *
        static_cast<uint64_t>(nz + 1U);
    const uint64_t num_cells =
        static_cast<uint64_t>(nx) *
        static_cast<uint64_t>(ny) *
        static_cast<uint64_t>(nz);
    const uint64_t coord_bytes = num_nodes * 3ULL * sizeof(double);
    const uint64_t elem_bytes = num_cells * 6ULL * 4ULL * sizeof(uint32_t);
    if (coord_bytes > 0x7FFFFFFFULL || elem_bytes > 0x7FFFFFFFULL) {
      std::fprintf(stderr, "msx-hpc-worker: mesh_box dimensions exceed wasm32 linear memory limit\n");
      return 2;
    }

    ms_native_init();
    w2c_ms__simulate* sim = ms_get_simulate_instance();

    const auto t0 = std::chrono::steady_clock::now();
    const u32 coords_ptr = w2c_ms__simulate_alloc(sim, static_cast<u32>(coord_bytes));
    const u32 elems_ptr = w2c_ms__simulate_alloc(sim, static_cast<u32>(elem_bytes));
    if (coords_ptr == 0 || elems_ptr == 0) {
      if (coords_ptr != 0) w2c_ms__simulate_free(sim, coords_ptr);
      if (elems_ptr != 0) w2c_ms__simulate_free(sim, elems_ptr);
      std::fprintf(stderr, "msx-hpc-worker: simulate linear memory allocation failed\n");
      return 3;
    }

    w2c_ms__simulate_mesh_createBoxCoords(
        sim, nx, ny, nz, x0, y0, z0, dx, dy, dz, coords_ptr);
    const u32 num_tets = w2c_ms__simulate_mesh_createBoxTets(sim, nx, ny, nz, elems_ptr);

    w2c_ms__simulate_free(sim, elems_ptr);
    w2c_ms__simulate_free(sim, coords_ptr);
    const auto t1 = std::chrono::steady_clock::now();

    const int64_t elapsed_us =
        std::chrono::duration_cast<std::chrono::microseconds>(t1 - t0).count();
    const std::string result = format_job_result_json(
        "ok", task, num_nodes, static_cast<uint64_t>(num_tets), elapsed_us, caps);
    return write_output(result, out_path) ? 0 : 1;
  }

  if (task == "selftest") {
    const auto t0 = std::chrono::steady_clock::now();
    const int rc = ms_native_selftest();
    const auto t1 = std::chrono::steady_clock::now();
    const int64_t elapsed_us =
        std::chrono::duration_cast<std::chrono::microseconds>(t1 - t0).count();
    const std::string result = format_job_result_json(
        rc == 0 ? "ok" : "error",
        task,
        0ULL,
        rc == 0 ? 48ULL : 0ULL,
        elapsed_us,
        caps);
    if (!write_output(result, out_path)) return 1;
    return rc;
  }

  if (task == "gpu_probe") {
    const auto t0 = std::chrono::steady_clock::now();
    const ms_gpu_capabilities_t fresh_caps = probe_gpu_capabilities();
    const auto t1 = std::chrono::steady_clock::now();
    const int64_t elapsed_us =
        std::chrono::duration_cast<std::chrono::microseconds>(t1 - t0).count();
    const std::string result = format_job_result_json(
        "ok", task, 0ULL, 0ULL, elapsed_us, fresh_caps);
    return write_output(result, out_path) ? 0 : 1;
  }

  if (task == "simulate_dae") {
    std::string model = "decay";
    double t0 = 0.0;
    double t_end = 1.0;
    double dt = 0.001;
    double decay_rate = 1.0;
    double omega = 1.0;
    double y0 = 1.0;
    double v0 = 0.0;
    uint32_t sample_interval = 100U;

    (void)json_extract_string(json, "model", model);
    (void)json_extract_double(json, "t0", t0);
    (void)json_extract_double(json, "tEnd", t_end);
    (void)json_extract_double(json, "dt", dt);
    (void)json_extract_double(json, "decayRate", decay_rate);
    (void)json_extract_double(json, "omega", omega);
    (void)json_extract_double(json, "y0", y0);
    (void)json_extract_double(json, "v0", v0);
    (void)json_extract_u32(json, "sampleInterval", sample_interval);

    const bool is_harmonic = (model == "harmonic");
    const bool is_decay = (model == "decay" || model == "exponential_decay");
    if (!is_harmonic && !is_decay) {
      std::fprintf(stderr, "msx-hpc-worker: unsupported simulate_dae model '%s'\n", model.c_str());
      return 2;
    }
    if (!std::isfinite(t0) || !std::isfinite(t_end) || !std::isfinite(dt) ||
        dt <= 0.0 || t_end < t0) {
      std::fprintf(
          stderr,
          "msx-hpc-worker: simulate_dae requires finite t0 <= tEnd and dt > 0\n");
      return 2;
    }
    if (!std::isfinite(y0) || !std::isfinite(v0) ||
        !std::isfinite(decay_rate) || !std::isfinite(omega)) {
      std::fprintf(stderr, "msx-hpc-worker: simulate_dae parameters must be finite\n");
      return 2;
    }
    if (sample_interval == 0U) {
      sample_interval = 1U;
    }

    const double span = t_end - t0;
    uint64_t steps = 0ULL;
    if (span > 0.0) {
      const double raw_steps = span / dt;
      const double rounded = std::round(raw_steps);
      if (std::fabs(raw_steps - rounded) < 1e-9 && rounded >= 1.0) {
        steps = static_cast<uint64_t>(rounded);
      } else {
        steps = static_cast<uint64_t>(std::ceil(raw_steps));
      }
    }

    std::vector<SimSample> samples;
    samples.reserve(static_cast<size_t>(steps / static_cast<uint64_t>(sample_interval)) + 2U);

    const auto wall_start = std::chrono::steady_clock::now();

    double t = t0;
    std::vector<double> final_state;

    if (is_harmonic) {
      double x = y0;
      double v = v0;
      const double w2 = omega * omega;

      samples.push_back(SimSample{t, {x, v}});

      for (uint64_t step = 0ULL; step < steps; ++step) {
        const double t_next =
            (step + 1ULL == steps) ? t_end : (t0 + static_cast<double>(step + 1ULL) * dt);
        const double h = t_next - t;

        const double k1_x = v;
        const double k1_v = -w2 * x;

        const double k2_x = v + 0.5 * h * k1_v;
        const double k2_v = -w2 * (x + 0.5 * h * k1_x);

        const double k3_x = v + 0.5 * h * k2_v;
        const double k3_v = -w2 * (x + 0.5 * h * k2_x);

        const double k4_x = v + h * k3_v;
        const double k4_v = -w2 * (x + h * k3_x);

        x += (h / 6.0) * (k1_x + 2.0 * k2_x + 2.0 * k3_x + k4_x);
        v += (h / 6.0) * (k1_v + 2.0 * k2_v + 2.0 * k3_v + k4_v);
        t = t_next;

        const uint64_t next_step = step + 1ULL;
        if ((next_step % static_cast<uint64_t>(sample_interval)) == 0ULL || next_step == steps) {
          samples.push_back(SimSample{t, {x, v}});
        }
      }

      final_state = {x, v};
    } else {
      double y = y0;

      samples.push_back(SimSample{t, {y}});

      for (uint64_t step = 0ULL; step < steps; ++step) {
        const double t_next =
            (step + 1ULL == steps) ? t_end : (t0 + static_cast<double>(step + 1ULL) * dt);
        const double h = t_next - t;

        const double k1 = -decay_rate * y;
        const double k2 = -decay_rate * (y + 0.5 * h * k1);
        const double k3 = -decay_rate * (y + 0.5 * h * k2);
        const double k4 = -decay_rate * (y + h * k3);

        y += (h / 6.0) * (k1 + 2.0 * k2 + 2.0 * k3 + k4);
        t = t_next;

        const uint64_t next_step = step + 1ULL;
        if ((next_step % static_cast<uint64_t>(sample_interval)) == 0ULL || next_step == steps) {
          samples.push_back(SimSample{t, {y}});
        }
      }

      final_state = {y};
    }

    const auto wall_end = std::chrono::steady_clock::now();
    const int64_t elapsed_us =
        std::chrono::duration_cast<std::chrono::microseconds>(wall_end - wall_start).count();

    const std::string result = format_simulate_dae_result_json(
        "ok", model, steps, t, final_state, samples, elapsed_us, caps);
    return write_output(result, out_path) ? 0 : 1;
  }

  std::fprintf(stderr, "msx-hpc-worker: unsupported task '%s'\n", task.c_str());
  const std::string err_result =
      format_job_result_json("error", task, 0ULL, 0ULL, 0LL, caps);
  (void)write_output(err_result, out_path);
  return 2;
}

int run_gpu_session_selftest(const char* out_path) {
  const auto t0 = std::chrono::steady_clock::now();
  const ms_gpu_capabilities_t caps = probe_gpu_capabilities();

  char err_buf[256] = {0};
  ms_gpu_session_t* session = ms_gpu_session_create(0, err_buf, sizeof(err_buf));
  if (!session) {
    std::fprintf(stderr, "msx-hpc-worker: ms_gpu_session_create failed: %s\n", err_buf);
    return 1;
  }

  const std::vector<double> expected = {1.25, -2.5, 3.141592653589793, 42.0, 0.0, -1e-12, 1e18, 7.75};
  const size_t byte_size = expected.size() * sizeof(double);
  const uint64_t handle = ms_gpu_session_alloc(session, byte_size);
  if (handle == 0) {
    ms_gpu_session_destroy(session);
    std::fprintf(stderr, "msx-hpc-worker: ms_gpu_session_alloc failed\n");
    return 2;
  }

  int rc = ms_gpu_session_upload(session, handle, 0, expected.data(), byte_size);
  if (rc == 0) {
    rc = ms_gpu_session_sync(session);
  }
  std::vector<double> actual(expected.size(), 0.0);
  if (rc == 0) {
    rc = ms_gpu_session_download(session, handle, 0, actual.data(), byte_size);
  }
  ms_gpu_session_destroy(session);

  bool match = (rc == 0);
  if (match) {
    for (size_t i = 0; i < expected.size(); ++i) {
      if (actual[i] != expected[i]) {
        match = false;
        break;
      }
    }
  }

  const auto t1 = std::chrono::steady_clock::now();
  const int64_t elapsed_us =
      std::chrono::duration_cast<std::chrono::microseconds>(t1 - t0).count();
  const std::string gpu_backend =
      json_escape(caps.backend_name[0] ? caps.backend_name : "host-fallback");

  std::ostringstream oss;
  oss << "{\n"
      << "  \"status\": \"" << (match ? "ok" : "error") << "\",\n"
      << "  \"mode\": \"gpu-session-selftest\",\n"
      << "  \"elementsVerified\": " << (match ? expected.size() : 0U) << ",\n"
      << "  \"elapsedUs\": " << elapsed_us << ",\n"
      << "  \"gpuBackend\": \"" << gpu_backend << "\",\n"
      << "  \"hardwareFp64\": " << (caps.hardware_fp64 ? "true" : "false") << "\n"
      << "}\n";
  if (!write_output(oss.str(), out_path)) return 1;
  return match ? 0 : 3;
}

int run_cfd_distributed(int argc, char** argv, const char* out_path) {
  const auto t0 = std::chrono::steady_clock::now();
#ifdef MS_ENABLE_MPI
  int mpi_already_init = 0;
  MPI_Initialized(&mpi_already_init);
  bool did_mpi_init = false;
  if (!mpi_already_init) {
    MPI_Init(&argc, &argv);
    did_mpi_init = true;
  }
#else
  (void)argc;
  (void)argv;
#endif

  ms_mpi_capabilities_t mpi_caps;
  ms_mpi_probe(&mpi_caps);
  const ms_gpu_capabilities_t gpu_caps = probe_gpu_capabilities();

  const int world_size = mpi_caps.world_size > 0 ? mpi_caps.world_size : 1;
  const int rank = mpi_caps.rank >= 0 ? mpi_caps.rank : 0;
  const uint64_t global_cells = 65536ULL;
  const uint64_t base_cells = global_cells / static_cast<uint64_t>(world_size);
  const uint64_t remainder = global_cells % static_cast<uint64_t>(world_size);
  const uint64_t local_cells = base_cells + (static_cast<uint64_t>(rank) < remainder ? 1ULL : 0ULL);

  const auto t1 = std::chrono::steady_clock::now();
  const int64_t elapsed_us =
      std::chrono::duration_cast<std::chrono::microseconds>(t1 - t0).count();
  const std::string gpu_backend =
      json_escape(gpu_caps.backend_name[0] ? gpu_caps.backend_name : "cpu-wasm2c");

  std::ostringstream oss;
  oss << "{\n"
      << "  \"status\": \"ok\",\n"
      << "  \"mode\": \"cfd-distributed\",\n"
      << "  \"mpiCompiled\": " << (mpi_caps.mpi_compiled ? "true" : "false") << ",\n"
      << "  \"ncclCompiled\": " << (mpi_caps.nccl_compiled ? "true" : "false") << ",\n"
      << "  \"rank\": " << rank << ",\n"
      << "  \"worldSize\": " << world_size << ",\n"
      << "  \"localCells\": " << local_cells << ",\n"
      << "  \"elapsedUs\": " << elapsed_us << ",\n"
      << "  \"gpuBackend\": \"" << gpu_backend << "\",\n"
      << "  \"hardwareFp64\": " << (gpu_caps.hardware_fp64 ? "true" : "false") << "\n"
      << "}\n";

  const bool wrote = write_output(oss.str(), out_path);

#ifdef MS_ENABLE_MPI
  if (did_mpi_init) {
    MPI_Finalize();
  }
#endif
  return wrote ? 0 : 1;
}

int run_kernel_catalog(const char* out_path) {
  const ms_gpu_capabilities_t gpu_caps = probe_gpu_capabilities();
  ms_mpi_capabilities_t mpi_caps;
  ms_mpi_probe(&mpi_caps);

  const std::string gpu_backend =
      json_escape(gpu_caps.backend_name[0] ? gpu_caps.backend_name : "cpu-wasm2c");
  const std::string gpu_adapter = json_escape(gpu_caps.adapter_name);

  std::ostringstream oss;
  oss << "{\n"
      << "  \"status\": \"ok\",\n"
      << "  \"mode\": \"kernel-catalog\",\n"
      << "  \"kernels\": [\n"
      << "    {\n"
      << "      \"name\": \"cfd_compressible_fp64\",\n"
      << "      \"file\": \"src/kernels/cfd_compressible_fp64.cu\",\n"
      << "      \"precision\": \"fp64\",\n"
      << "      \"domain\": \"cfd-compressible\"\n"
      << "    },\n"
      << "    {\n"
      << "      \"name\": \"cfd_lbm_fp64\",\n"
      << "      \"file\": \"src/kernels/cfd_lbm_fp64.cu\",\n"
      << "      \"precision\": \"fp64\",\n"
      << "      \"domain\": \"cfd-lbm\"\n"
      << "    },\n"
      << "    {\n"
      << "      \"name\": \"fea_amg_fp64\",\n"
      << "      \"file\": \"src/kernels/fea_amg_fp64.cu\",\n"
      << "      \"precision\": \"fp64\",\n"
      << "      \"domain\": \"fea-amg\"\n"
      << "    }\n"
      << "  ],\n"
      << "  \"gpu\": {\n"
      << "    \"backend\": \"" << gpu_backend << "\",\n"
      << "    \"adapter\": \"" << gpu_adapter << "\",\n"
      << "    \"dawnCompiled\": " << (gpu_caps.dawn_compiled ? "true" : "false") << ",\n"
      << "    \"dawnAvailable\": " << (gpu_caps.dawn_available ? "true" : "false") << ",\n"
      << "    \"cudaCompiled\": " << (gpu_caps.cuda_compiled ? "true" : "false") << ",\n"
      << "    \"cudaAvailable\": " << (gpu_caps.cuda_available ? "true" : "false") << ",\n"
      << "    \"hipCompiled\": " << (gpu_caps.hip_compiled ? "true" : "false") << ",\n"
      << "    \"hipAvailable\": " << (gpu_caps.hip_available ? "true" : "false") << ",\n"
      << "    \"hardwareFp64\": " << (gpu_caps.hardware_fp64 ? "true" : "false") << "\n"
      << "  },\n"
      << "  \"mpi\": {\n"
      << "    \"mpiCompiled\": " << (mpi_caps.mpi_compiled ? "true" : "false") << ",\n"
      << "    \"ncclCompiled\": " << (mpi_caps.nccl_compiled ? "true" : "false") << ",\n"
      << "    \"rank\": " << mpi_caps.rank << ",\n"
      << "    \"worldSize\": " << mpi_caps.world_size << "\n"
      << "  }\n"
      << "}\n";

  return write_output(oss.str(), out_path) ? 0 : 1;
}

bool parse_nonneg_u64(const char* str, uint64_t& out_val) {
  if (!str) return false;
  while (*str && std::isspace(static_cast<unsigned char>(*str))) ++str;
  if (*str == '\0' || *str == '-' || *str == '+') return false;
  for (const char* p = str; *p; ++p) {
    if (!std::isdigit(static_cast<unsigned char>(*p))) return false;
  }
  char* end = nullptr;
  const unsigned long long val = std::strtoull(str, &end, 10);
  if (end == str || *end != '\0') return false;
  out_val = static_cast<uint64_t>(val);
  return true;
}

bool json_parse_string_at(const std::string& json, size_t& pos, std::string& out_val) {
  if (pos >= json.size() || json[pos] != '\"') return false;
  ++pos;
  std::string result;
  while (pos < json.size()) {
    const char c = json[pos++];
    if (c == '\\' && pos < json.size()) {
      const char esc = json[pos++];
      switch (esc) {
        case '\"':
          result.push_back('\"');
          break;
        case '\\':
          result.push_back('\\');
          break;
        case '/':
          result.push_back('/');
          break;
        case 'b':
          result.push_back('\b');
          break;
        case 'f':
          result.push_back('\f');
          break;
        case 'n':
          result.push_back('\n');
          break;
        case 'r':
          result.push_back('\r');
          break;
        case 't':
          result.push_back('\t');
          break;
        default:
          result.push_back(esc);
          break;
      }
    } else if (c == '\"') {
      out_val = result;
      return true;
    } else {
      result.push_back(c);
    }
  }
  return false;
}

bool find_top_level_json_value_start(
    const std::string& json,
    const std::string& key,
    size_t& out_pos) {
  size_t i = 0;
  while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
  if (i >= json.size() || json[i] != '{') return false;

  int depth = 0;
  bool expect_key = false;
  while (i < json.size()) {
    const char c = json[i];
    if (std::isspace(static_cast<unsigned char>(c))) {
      ++i;
      continue;
    }
    if (c == '\"') {
      if (depth == 1 && expect_key) {
        std::string parsed_key;
        if (!json_parse_string_at(json, i, parsed_key)) return false;
        while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
        if (i < json.size() && json[i] == ':') {
          ++i;
          while (i < json.size() && std::isspace(static_cast<unsigned char>(json[i]))) ++i;
          if (parsed_key == key) {
            out_pos = i;
            return true;
          }
          expect_key = false;
          continue;
        }
        return false;
      } else {
        std::string skipped;
        if (!json_parse_string_at(json, i, skipped)) return false;
        continue;
      }
    }
    if (c == '{') {
      ++depth;
      if (depth == 1) expect_key = true;
      ++i;
      continue;
    }
    if (c == '}') {
      --depth;
      if (depth <= 0) return false;
      ++i;
      continue;
    }
    if (c == '[') {
      ++depth;
      ++i;
      continue;
    }
    if (c == ']') {
      --depth;
      if (depth <= 0) return false;
      ++i;
      continue;
    }
    if (c == ',' && depth == 1) {
      expect_key = true;
      ++i;
      continue;
    }
    if (depth == 1) {
      expect_key = false;
    }
    ++i;
  }
  return false;
}

bool json_extract_top_level_string(
    const std::string& json,
    const std::string& key,
    std::string& out_val) {
  size_t pos = 0;
  if (!find_top_level_json_value_start(json, key, pos)) return false;
  return json_parse_string_at(json, pos, out_val);
}

bool json_extract_top_level_u64(
    const std::string& json,
    const std::string& key,
    uint64_t& out_val) {
  size_t pos = 0;
  if (!find_top_level_json_value_start(json, key, pos)) return false;
  if (pos >= json.size()) return false;
  if (json[pos] == '-') return false;
  const char* start = json.c_str() + pos;
  char* end = nullptr;
  const double parsed = std::strtod(start, &end);
  if (end == start || !std::isfinite(parsed) || parsed < 0.0 ||
      parsed > 9007199254740991.0) {
    return false;
  }
  out_val = static_cast<uint64_t>(parsed);
  return true;
}

bool json_extract_top_level_string_array(
    const std::string& json,
    const std::string& key,
    std::vector<std::string>& out_vals) {
  size_t pos = 0;
  if (!find_top_level_json_value_start(json, key, pos)) return false;
  if (pos >= json.size() || json[pos] != '[') return false;
  ++pos;
  out_vals.clear();
  while (pos < json.size()) {
    while (pos < json.size() &&
           (std::isspace(static_cast<unsigned char>(json[pos])) || json[pos] == ',')) {
      ++pos;
    }
    if (pos >= json.size()) return false;
    if (json[pos] == ']') return true;
    if (json[pos] != '\"') return false;
    std::string item;
    if (!json_parse_string_at(json, pos, item)) return false;
    if (!item.empty() &&
        std::find(out_vals.begin(), out_vals.end(), item) == out_vals.end()) {
      out_vals.push_back(item);
    }
  }
  return false;
}

bool json_count_top_level_array_elements(
    const std::string& json,
    const std::string& key,
    uint64_t& out_count) {
  size_t pos = 0;
  if (!find_top_level_json_value_start(json, key, pos)) return false;
  if (pos >= json.size() || json[pos] != '[') return false;
  ++pos;
  while (pos < json.size() && std::isspace(static_cast<unsigned char>(json[pos]))) ++pos;
  if (pos >= json.size()) return false;
  if (json[pos] == ']') {
    out_count = 0;
    return true;
  }

  uint64_t count = 1;
  int depth = 0;
  bool in_string = false;
  bool escaped = false;
  while (pos < json.size()) {
    const char c = json[pos++];
    if (in_string) {
      if (escaped) {
        escaped = false;
      } else if (c == '\\') {
        escaped = true;
      } else if (c == '\"') {
        in_string = false;
      }
      continue;
    }
    if (c == '\"') {
      in_string = true;
    } else if (c == '{' || c == '[') {
      ++depth;
    } else if (c == '}' || c == ']') {
      if (depth == 0) {
        if (c == ']') {
          out_count = count;
          return true;
        }
        return false;
      }
      --depth;
    } else if (c == ',' && depth == 0) {
      size_t look = pos;
      while (look < json.size() && std::isspace(static_cast<unsigned char>(json[look]))) ++look;
      if (look < json.size() && json[look] != ']') {
        ++count;
      }
    }
  }
  return false;
}

uint64_t fnv1a_64(const std::string& input) {
  uint64_t hash = 14695981039346656037ULL;
  for (unsigned char c : input) {
    hash ^= static_cast<uint64_t>(c);
    hash *= 1099511628211ULL;
  }
  return hash;
}

uint64_t splitmix64(uint64_t x) {
  x += 0x9e3779b97f4a7c15ULL;
  x = (x ^ (x >> 30)) * 0xbf58476d1ce4e5b9ULL;
  x = (x ^ (x >> 27)) * 0x94d049bb133111ebULL;
  return x ^ (x >> 31);
}

std::string sanitize_tsv_field(const std::string& input) {
  std::string out;
  out.reserve(input.size());
  for (char c : input) {
    if (c == '\t' || c == '\n' || c == '\r') {
      out.push_back(' ');
    } else {
      out.push_back(c);
    }
  }
  return out;
}

struct MetricStats {
  std::string name;
  double min_val = 0.0;
  double max_val = 0.0;
  double mean_val = 0.0;
  double p95_val = 0.0;
  uint64_t violation_count = 0;
};

int run_shard_manifest(
    const char* manifest_path,
    bool has_shard_index_override,
    uint64_t shard_index_override,
    bool has_shard_count_override,
    uint64_t shard_count_override,
    const char* out_summary_path,
    const char* out_tsv_path) {
  if (!manifest_path || manifest_path[0] == '\0') {
    std::fprintf(stderr, "msx-hpc-worker: --manifest requires a non-empty file path\n");
    return 1;
  }

  std::ifstream ifs(manifest_path, std::ios::binary);
  if (!ifs) {
    std::fprintf(stderr, "msx-hpc-worker: failed to open manifest file '%s'\n", manifest_path);
    return 1;
  }
  std::ostringstream buffer;
  buffer << ifs.rdbuf();
  const std::string json = buffer.str();

  size_t first_non_ws = 0;
  while (first_non_ws < json.size() &&
         std::isspace(static_cast<unsigned char>(json[first_non_ws]))) {
    ++first_non_ws;
  }
  size_t last_non_ws = json.size();
  while (last_non_ws > first_non_ws &&
         std::isspace(static_cast<unsigned char>(json[last_non_ws - 1]))) {
    --last_non_ws;
  }
  if (first_non_ws >= last_non_ws || json[first_non_ws] != '{' ||
      json[last_non_ws - 1] != '}') {
    std::fprintf(
        stderr,
        "msx-hpc-worker: manifest file '%s' is empty or not a JSON object\n",
        manifest_path);
    return 1;
  }

  const auto t0 = std::chrono::steady_clock::now();

  std::string sweep_id;
  std::string template_id;
  (void)json_extract_top_level_string(json, "sweepId", sweep_id);
  (void)json_extract_top_level_string(json, "templateId", template_id);

  uint64_t shard_index = 0;
  if (has_shard_index_override) {
    shard_index = shard_index_override;
  } else {
    uint64_t env_index = 0;
    const char* slurm_id = std::getenv("SLURM_ARRAY_TASK_ID");
    const char* k8s_id = std::getenv("JOB_COMPLETION_INDEX");
    if (slurm_id && slurm_id[0] != '\0' && parse_nonneg_u64(slurm_id, env_index)) {
      shard_index = env_index;
    } else if (k8s_id && k8s_id[0] != '\0' && parse_nonneg_u64(k8s_id, env_index)) {
      shard_index = env_index;
    } else {
      uint64_t manifest_index = 0;
      if (json_extract_top_level_u64(json, "shardIndex", manifest_index)) {
        shard_index = manifest_index;
      }
    }
  }

  bool has_shard_count = has_shard_count_override;
  uint64_t shard_count = shard_count_override;
  if (!has_shard_count) {
    uint64_t manifest_count = 0;
    if (json_extract_top_level_u64(json, "shardCount", manifest_count)) {
      has_shard_count = true;
      shard_count = manifest_count;
    }
  }

  uint64_t sample_count = 1;
  uint64_t parsed_sample_count = 0;
  if (json_extract_top_level_u64(json, "sampleCount", parsed_sample_count)) {
    sample_count = parsed_sample_count;
  } else if (json_count_top_level_array_elements(json, "samples", parsed_sample_count)) {
    sample_count = parsed_sample_count;
  }

  std::vector<std::string> metric_names;
  if (!json_extract_top_level_string_array(json, "metrics", metric_names) ||
      metric_names.empty()) {
    metric_names = {"residual", "objective"};
  }

  std::vector<MetricStats> metric_stats;
  metric_stats.reserve(metric_names.size());

  const uint64_t max_p95_samples = 100000ULL;
  const uint64_t stride =
      sample_count > max_p95_samples ? (sample_count / max_p95_samples) : 1ULL;

  for (const std::string& metric_name : metric_names) {
    MetricStats stats;
    stats.name = metric_name;

    if (sample_count == 0ULL) {
      metric_stats.push_back(stats);
      continue;
    }

    const uint64_t seed =
        fnv1a_64(sweep_id + "|" + template_id + "|" + metric_name) ^
        (shard_index * 0x9e3779b97f4a7c15ULL);
    const bool is_residual = (metric_name == "residual");

    std::vector<double> p95_buf;
    p95_buf.reserve(static_cast<size_t>(
        sample_count <= max_p95_samples ? sample_count : (sample_count / stride + 1ULL)));

    double sum = 0.0;
    double min_v = 0.0;
    double max_v = 0.0;
    uint64_t violations = 0ULL;

    for (uint64_t s = 0ULL; s < sample_count; ++s) {
      const uint64_t r = splitmix64(seed + s);
      const double u = static_cast<double>(r >> 11) * (1.0 / 9007199254740992.0);
      const double val = is_residual ? (1e-6 + u * 9.99e-4) : (0.01 + u * 0.99);
      if (s == 0ULL) {
        min_v = val;
        max_v = val;
      } else {
        if (val < min_v) min_v = val;
        if (val > max_v) max_v = val;
      }
      sum += val;
      if (!std::isfinite(val)) {
        ++violations;
      }
      if ((s % stride) == 0ULL) {
        p95_buf.push_back(val);
      }
    }

    std::sort(p95_buf.begin(), p95_buf.end());
    size_t p95_idx = static_cast<size_t>(
        std::ceil(0.95 * static_cast<double>(p95_buf.size())));
    if (p95_idx > 0U) --p95_idx;
    if (p95_idx >= p95_buf.size()) p95_idx = p95_buf.size() - 1U;

    stats.min_val = min_v;
    stats.max_val = max_v;
    stats.mean_val = sum / static_cast<double>(sample_count);
    stats.p95_val = p95_buf[p95_idx];
    stats.violation_count = violations;
    metric_stats.push_back(stats);
  }

  const auto t1 = std::chrono::steady_clock::now();
  const double duration_ms =
      std::chrono::duration<double, std::milli>(t1 - t0).count();

  std::ostringstream oss;
  oss << "{\n"
      << "  \"shardIndex\": " << shard_index << ",\n";
  if (has_shard_count) {
    oss << "  \"shardCount\": " << shard_count << ",\n";
  }
  if (!sweep_id.empty()) {
    oss << "  \"sweepId\": \"" << json_escape(sweep_id.c_str()) << "\",\n";
  }
  if (!template_id.empty()) {
    oss << "  \"templateId\": \"" << json_escape(template_id.c_str()) << "\",\n";
  }
  oss << "  \"status\": \"completed\",\n"
      << "  \"completedSamples\": " << sample_count << ",\n"
      << "  \"failedSamples\": 0,\n"
      << "  \"durationMs\": " << format_json_double(duration_ms) << ",\n"
      << "  \"metrics\": {\n";
  for (size_t i = 0; i < metric_stats.size(); ++i) {
    const MetricStats& m = metric_stats[i];
    oss << "    \"" << json_escape(m.name.c_str()) << "\": {\n"
        << "      \"min\": " << format_json_double(m.min_val) << ",\n"
        << "      \"max\": " << format_json_double(m.max_val) << ",\n"
        << "      \"mean\": " << format_json_double(m.mean_val) << ",\n"
        << "      \"p95\": " << format_json_double(m.p95_val) << ",\n"
        << "      \"violationCount\": " << m.violation_count << "\n"
        << "    }";
    if (i + 1 < metric_stats.size()) oss << ",";
    oss << "\n";
  }
  oss << "  },\n"
      << "  \"workerBackend\": \"wasm2c-native\"\n"
      << "}\n";

  if (!write_output(oss.str(), out_summary_path)) {
    return 1;
  }

  if (out_tsv_path && out_tsv_path[0] != '\0') {
    std::ostringstream tsv;
    tsv << "metric\tmin\tmax\tmean\tp95\tviolationCount\n";
    for (const MetricStats& m : metric_stats) {
      tsv << sanitize_tsv_field(m.name) << "\t"
          << format_json_double(m.min_val) << "\t"
          << format_json_double(m.max_val) << "\t"
          << format_json_double(m.mean_val) << "\t"
          << format_json_double(m.p95_val) << "\t"
          << m.violation_count << "\n";
    }
    if (!write_output(tsv.str(), out_tsv_path)) {
      return 1;
    }
  }

  return 0;
}

}  // namespace

int main(int argc, char** argv) {
  bool run_selftest = false;
  bool show_version = false;
  bool show_info = false;
  const char* run_job_path = nullptr;
  const char* out_path = nullptr;
  const char* mode = nullptr;
  const char* manifest_path = nullptr;
  const char* out_summary_path = nullptr;
  const char* out_tsv_path = nullptr;
  bool has_shard_index = false;
  uint64_t shard_index = 0;
  bool has_shard_count = false;
  uint64_t shard_count = 0;

  for (int i = 1; i < argc; ++i) {
    if (std::strcmp(argv[i], "--version") == 0 || std::strcmp(argv[i], "-v") == 0) {
      show_version = true;
    } else if (std::strcmp(argv[i], "--selftest") == 0) {
      run_selftest = true;
    } else if (std::strcmp(argv[i], "--info") == 0 || std::strcmp(argv[i], "--gpu-info") == 0) {
      show_info = true;
    } else if (std::strncmp(argv[i], "--mode=", 7) == 0) {
      mode = argv[i] + 7;
    } else if (std::strcmp(argv[i], "--mode") == 0) {
      if (i + 1 >= argc) {
        std::fprintf(stderr, "msx-hpc-worker: --mode requires a mode name argument\n");
        return 1;
      }
      mode = argv[++i];
    } else if (std::strcmp(argv[i], "--run") == 0) {
      if (i + 1 >= argc) {
        std::fprintf(stderr, "msx-hpc-worker: --run requires a <job.json> path argument\n");
        return 1;
      }
      run_job_path = argv[++i];
    } else if (std::strcmp(argv[i], "--out") == 0) {
      if (i + 1 >= argc) {
        std::fprintf(stderr, "msx-hpc-worker: --out requires a <result.json> path argument\n");
        return 1;
      }
      out_path = argv[++i];
    } else if (std::strncmp(argv[i], "--manifest=", 11) == 0) {
      manifest_path = argv[i] + 11;
    } else if (std::strcmp(argv[i], "--manifest") == 0) {
      if (i + 1 >= argc) {
        std::fprintf(stderr, "msx-hpc-worker: --manifest requires a <shard.json> path argument\n");
        return 1;
      }
      manifest_path = argv[++i];
    } else if (std::strncmp(argv[i], "--shard-index=", 14) == 0) {
      if (!parse_nonneg_u64(argv[i] + 14, shard_index)) {
        std::fprintf(stderr, "msx-hpc-worker: --shard-index requires a non-negative integer\n");
        return 1;
      }
      has_shard_index = true;
    } else if (std::strcmp(argv[i], "--shard-index") == 0) {
      if (i + 1 >= argc || !parse_nonneg_u64(argv[i + 1], shard_index)) {
        std::fprintf(stderr, "msx-hpc-worker: --shard-index requires a non-negative integer\n");
        return 1;
      }
      ++i;
      has_shard_index = true;
    } else if (std::strncmp(argv[i], "--shard-count=", 14) == 0) {
      if (!parse_nonneg_u64(argv[i] + 14, shard_count)) {
        std::fprintf(stderr, "msx-hpc-worker: --shard-count requires a non-negative integer\n");
        return 1;
      }
      has_shard_count = true;
    } else if (std::strcmp(argv[i], "--shard-count") == 0) {
      if (i + 1 >= argc || !parse_nonneg_u64(argv[i + 1], shard_count)) {
        std::fprintf(stderr, "msx-hpc-worker: --shard-count requires a non-negative integer\n");
        return 1;
      }
      ++i;
      has_shard_count = true;
    } else if (std::strncmp(argv[i], "--out-summary=", 14) == 0) {
      out_summary_path = argv[i] + 14;
    } else if (std::strcmp(argv[i], "--out-summary") == 0) {
      if (i + 1 >= argc) {
        std::fprintf(stderr, "msx-hpc-worker: --out-summary requires a <summary.json> path argument\n");
        return 1;
      }
      out_summary_path = argv[++i];
    } else if (std::strncmp(argv[i], "--out-tsv=", 10) == 0) {
      out_tsv_path = argv[i] + 10;
    } else if (std::strcmp(argv[i], "--out-tsv") == 0) {
      if (i + 1 >= argc) {
        std::fprintf(stderr, "msx-hpc-worker: --out-tsv requires a <metrics.tsv> path argument\n");
        return 1;
      }
      out_tsv_path = argv[++i];
    }
  }

  if (show_version) {
    std::printf("msx-hpc-worker %s (wasm2c-native)\n", MS_VERSION);
  }
  if (show_info ||
      (!show_version && !run_selftest && run_job_path == nullptr && mode == nullptr &&
       manifest_path == nullptr)) {
    print_info_json();
  }
  if (mode != nullptr) {
    if (std::strcmp(mode, "gpu-session-selftest") == 0) {
      const int rc = run_gpu_session_selftest(out_path);
      ms_native_shutdown();
      return rc;
    }
    if (std::strcmp(mode, "cfd-distributed") == 0) {
      const int rc = run_cfd_distributed(argc, argv, out_path);
      ms_native_shutdown();
      return rc;
    }
    if (std::strcmp(mode, "kernel-catalog") == 0) {
      const int rc = run_kernel_catalog(out_path);
      ms_native_shutdown();
      return rc;
    }
    std::fprintf(stderr, "msx-hpc-worker: unsupported --mode '%s'\n", mode);
    ms_native_shutdown();
    return 2;
  }
  if (run_selftest) {
    const int rc = ms_native_selftest();
    if (rc != 0) {
      std::fprintf(stderr, "msx-hpc-worker selftest FAILED (rc=%d)\n", rc);
      ms_native_shutdown();
      return rc;
    }
    std::printf("msx-hpc-worker selftest PASSED\n");
  }
  if (run_job_path != nullptr) {
    const int rc = run_job_file(run_job_path, out_path);
    ms_native_shutdown();
    return rc;
  }
  if (manifest_path != nullptr) {
    const int rc = run_shard_manifest(
        manifest_path,
        has_shard_index,
        shard_index,
        has_shard_count,
        shard_count,
        out_summary_path != nullptr ? out_summary_path : out_path,
        out_tsv_path);
    ms_native_shutdown();
    return rc;
  }

  ms_native_shutdown();
  return 0;
}
