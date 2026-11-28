import './index.widget'
import '../widget-example/index.js'
import { installStreamingCallSimulator } from './dev/streamingCallSimulator'
import { showHeadsetSimulator } from './dev/headsetSimulator'

installStreamingCallSimulator()
// window.phoneIslandDev.showHeadsetSimulator() opens the panel of the fake headset
;(window as any).phoneIslandDev.showHeadsetSimulator = showHeadsetSimulator
