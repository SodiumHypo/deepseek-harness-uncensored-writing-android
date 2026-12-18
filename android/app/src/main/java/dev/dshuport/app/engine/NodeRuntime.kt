package dev.dshuport.app.engine

/**
 * JNI entry point into libnode.so (see android/native/engine-jni/dshengine.cc).
 *
 * `nativeStart` blocks until the Node event loop exits. `node::Start` may only be
 * called once per process, so EngineService runs in the dedicated `:engine` process.
 */
object NodeRuntime {
    init {
        System.loadLibrary("c++_shared")
        System.loadLibrary("node")
        System.loadLibrary("dshengine")
    }

    /**
     * @param args argv for Node (without argv[0]); "node" is prepended natively.
     * @param stdinFd file descriptor dup2'd onto stdin, or -1 to keep the current one.
     * @param stdoutFd file descriptor dup2'd onto stdout, or -1.
     * @param stderrFd file descriptor dup2'd onto stderr, or -1.
     * @return the process exit code returned by node::Start.
     */
    @JvmStatic
    external fun nativeStart(args: Array<String>, stdinFd: Int, stdoutFd: Int, stderrFd: Int): Int
}
