import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LuaState } from './src/lua/state.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const wasmUri = path.join(here, 'third_party/wasmoon-lua5.1/dist/liblua5.1.wasm');
const st = await LuaState.create(wasmUri);
try {
    st.doStringSync('print("hello from lua", _VERSION, type(debug), type(debug.traceback))', 'test');
    st.doStringSync('print("bit:", bit.band(0xff, 0x0f), "io:", type(io), "os:", type(os))', 'test');
    st.doStringSync('local ok, err = pcall(function() os.execute("ls") end); print("os.execute:", ok, err)', 'test');
    st.doStringSync('print("wag.hook type:", type(wag.hook), type(wag.hook.on_frame_main))', 'test');
} finally { st.close(); }
