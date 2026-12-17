# Convert a Hugging Face Whisper fine-tune (model.safetensors) to whisper.cpp's ggml format.
# Same output as whisper.cpp's models/convert-h5-to-ggml.py, but without torch or transformers:
# it reads the safetensors file directly with numpy (bf16/f16/f32 all handled).
#
#   python3 -I convert-hf-whisper.py <hf model dir> <mel_filters.npz> <out.bin>
import json, struct, sys
from pathlib import Path
import numpy as np

dir_model, mel_path, out_path = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])

conv_map = {
    'self_attn.k_proj': 'attn.key', 'self_attn.q_proj': 'attn.query', 'self_attn.v_proj': 'attn.value',
    'self_attn.out_proj': 'attn.out', 'self_attn_layer_norm': 'attn_ln',
    'encoder_attn.q_proj': 'cross_attn.query', 'encoder_attn.v_proj': 'cross_attn.value',
    'encoder_attn.out_proj': 'cross_attn.out', 'encoder_attn_layer_norm': 'cross_attn_ln',
    'fc1': 'mlp.0', 'fc2': 'mlp.2', 'final_layer_norm': 'mlp_ln',
    'encoder.layer_norm.bias': 'encoder.ln_post.bias', 'encoder.layer_norm.weight': 'encoder.ln_post.weight',
    'encoder.embed_positions.weight': 'encoder.positional_embedding',
    'decoder.layer_norm.bias': 'decoder.ln.bias', 'decoder.layer_norm.weight': 'decoder.ln.weight',
    'decoder.embed_positions.weight': 'decoder.positional_embedding',
    'decoder.embed_tokens.weight': 'decoder.token_embedding.weight',
}

def bytes_to_unicode():
    bs = list(range(ord("!"), ord("~") + 1)) + list(range(ord("¡"), ord("¬") + 1)) + list(range(ord("®"), ord("ÿ") + 1))
    cs = bs[:]
    n = 0
    for b in range(2 ** 8):
        if b not in bs:
            bs.append(b); cs.append(2 ** 8 + n); n += 1
    return dict(zip(bs, [chr(c) for c in cs]))

def read_safetensors(path):
    """Yield (name, float32 array) without loading the whole file into memory."""
    with open(path, 'rb') as f:
        n = struct.unpack('<Q', f.read(8))[0]
        header = json.loads(f.read(n))
    data = np.memmap(path, dtype=np.uint8, mode='r', offset=8 + n)
    for name, meta in header.items():
        if name == '__metadata__':
            continue
        a, b = meta['data_offsets']
        raw = data[a:b]
        dt = meta['dtype']
        if dt == 'BF16':
            arr = (raw.view(np.uint16).astype(np.uint32) << 16).view(np.float32)
        elif dt == 'F16':
            arr = raw.view(np.float16).astype(np.float32)
        elif dt == 'F32':
            arr = raw.view(np.float32).copy()
        else:
            raise SystemExit(f'unsupported dtype {dt} for {name}')
        yield name, arr.reshape(meta['shape'])

hp = json.load(open(dir_model / 'config.json', encoding='utf8'))
max_length = hp.get('max_length') or hp.get('max_target_positions', 448)
tokens = json.load(open(dir_model / 'vocab.json', encoding='utf8'))
with np.load(mel_path, allow_pickle=False) as f:
    filters = f[f"mel_{hp['num_mel_bins']}"].astype(np.float32)

out = open(out_path, 'wb')
out.write(struct.pack('i', 0x67676d6c))
for v in [hp['vocab_size'], hp['max_source_positions'], hp['d_model'], hp['encoder_attention_heads'], hp['encoder_layers'],
          int(max_length), hp['d_model'], hp['decoder_attention_heads'], hp['decoder_layers'], hp['num_mel_bins'], 1]:
    out.write(struct.pack('i', v))
out.write(struct.pack('i', filters.shape[0])); out.write(struct.pack('i', filters.shape[1]))
filters.tofile(out)

byte_decoder = {v: k for k, v in bytes_to_unicode().items()}
out.write(struct.pack('i', len(tokens)))
for tok, _ in sorted(tokens.items(), key=lambda x: x[1]):
    text = bytearray([byte_decoder[c] for c in tok])
    out.write(struct.pack('i', len(text))); out.write(text)

count = 0
for src, arr in read_safetensors(dir_model / 'model.safetensors'):
    if src == 'proj_out.weight':
        continue   # tied to the token embedding; whisper.cpp does not read it
    nn = src.split('.')[1:] if src.startswith('model.') else src.split('.')
    if nn[1] == 'layers':
        nn[1] = 'blocks'
        key = '.'.join(nn[3:-1])
        mapped = ('attn.key' if nn[0] == 'encoder' else 'cross_attn.key') if key == 'encoder_attn.k_proj' else conv_map[key]
        name = '.'.join(nn[:3] + [mapped] + nn[-1:])
    else:
        name = '.'.join(nn)
        name = conv_map.get(name, name)
    data = np.squeeze(arr)
    if name in ('encoder.conv1.bias', 'encoder.conv2.bias'):
        data = data.reshape(data.shape[0], 1)
    n_dims = len(data.shape)
    small = n_dims < 2 or name in ('encoder.conv1.bias', 'encoder.conv2.bias', 'encoder.positional_embedding', 'decoder.positional_embedding')
    data = data.astype(np.float32 if small else np.float16)
    s = name.encode('utf-8')
    out.write(struct.pack('iii', n_dims, len(s), 0 if small else 1))
    for i in range(n_dims):
        out.write(struct.pack('i', data.shape[n_dims - 1 - i]))
    out.write(s)
    data.tofile(out)
    count += 1
out.close()
print(f'converted {count} tensors -> {out_path}')
